// ============================================================
// MatchCommandService (B4a) — owner command channel
//
// A SUBMIT_ANSWER (or player_disconnect) can arrive on ANY node — whichever
// the player's socket is on — but the authoritative mutation of match:state
// must happen on the OWNER only. This service is the durable transport that
// carries commands to the owner: a per-match Redis Stream `match:cmd:<id>`
// (XADD → owner XREADGROUP + XACK) giving at-least-once delivery, ordering
// within a match, retry of un-acked entries, and replay for audit.
//
// B4a is the transport scaffolding only — the authoritative apply
// (`dispatcher`) is wired by B4b/B5. Until a dispatcher is set, `apply`
// returns "RETRY" so nothing is acked/lost.
// ============================================================

import { randomUUID } from "node:crypto";
import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { Server } from "socket.io";
import { RedisService, StreamEntry } from "../redis/redis.service";
import { MatchService } from "./match.service";
import { MatchOwnershipService } from "./match-ownership.service";
import { ClusterService } from "../cluster/cluster.service";
import {
  type CommandEnvelope,
  commandEnvelopeSchema,
  type OwnerCommandBody,
  type PlayerReconnectBody,
  type SubmitAnswerBody,
  type CardPickBody,
  type CardPlayBody,
  type VoteBanTopicBody,
  type ForceFinishMatchBody,
} from "./dto/match-command.dto";
import {
  applyAnswerCommand,
  applyDisconnectCommand,
  applyForceFinishCommand,
  applyReconnectCommand,
  type AuthoritativeCommandContext,
} from "./match-command-authoritative";
import {
  applyCardPickCommand,
  applyCardPlayCommand,
} from "./match-card-command-authoritative";
import { applyVoteBanTopicCommand } from "./match-vote-command-authoritative";
import { appliedSetKey } from "./match-command.keys";

export {
  type CommandEnvelope,
  commandEnvelopeSchema,
  type OwnerCommandBody,
  type PlayerDisconnectBody,
  type PlayerReconnectBody,
  type SubmitAnswerBody,
  type CardPickBody,
  type CardPlayBody,
  type VoteBanTopicBody,
  type ForceFinishMatchBody,
} from "./dto/match-command.dto";

/**
 * Shared envelope factory (B4a/B5). Stamps the required transport fields —
 * `eventId` (uuid dedup key), `schemaVersion`, `emittedAt` — so producers never
 * hand-roll an envelope (and can't omit a field or inject a wrong `matchId`).
 */
export function makeCommandEnvelope<T extends OwnerCommandBody>(input: {
  matchId: string;
  emittedByNodeId: string;
  body: T;
}): CommandEnvelope<T> {
  return {
    eventId: randomUUID(),
    schemaVersion: 1,
    matchId: input.matchId,
    emittedByNodeId: input.emittedByNodeId,
    emittedAt: Date.now(),
    body: input.body,
  };
}

/** Authoritative-apply outcome. XACK on the first three; leave RETRY pending. */
export type CommandOutcome =
  | "APPLIED"
  | "DUPLICATE_EVENT"
  | "DUPLICATE_SUBMISSION"
  | "RETRY";

/**
 * The authoritative apply dispatcher — wired by B4b (submit_answer) / B5
 * (player_disconnect). Receives the validated envelope + the CURRENT
 * `{ fence, leaseValue }` ownership snapshot so the fenced CAS can reject a
 * stale owner. Returns the typed outcome that drives the ack decision.
 */
export type CommandDispatcher = (
  env: CommandEnvelope,
  owner: { fence: number; leaseValue: string },
  server: Server,
) => Promise<CommandOutcome>;

/**
 * B4b/B5 fenced side effects — wired by GameLoopService. They run AFTER a
 * successful fenced persist and re-validate the owner snapshot before touching
 * the wire, so an ex-owner can never broadcast. Kept out of MatchCommandService
 * (which owns transport + dedup) to avoid a DI cycle with GameLoopService.
 */
export interface CommandSideEffects {
  publishAnswerResult(
    env: CommandEnvelope<SubmitAnswerBody>,
    roomId: string,
    result: {
      submissionId: string;
      isCorrect: boolean;
      responseTimeMs: number;
    },
    roundNo: number,
    server: Server,
  ): void;
  checkEarlyTermination(
    matchId: string,
    roomId: string,
    server: Server,
  ): Promise<void>;
  /** B5: player_disconnect authoritative handling. Optional until B5 wires it. */
  handlePlayerDisconnect?(
    env: CommandEnvelope,
    owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome>;
  /** Owner-side terminal finish forwarded by a non-owner presence leader. */
  handleForceFinishMatch?(
    env: CommandEnvelope<ForceFinishMatchBody>,
    owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome>;
}

export { appliedSetKey } from "./match-command.keys";

export const OWNER_GROUP = "owners";
/** Min-idle before a pending entry is eligible for takeover (XAUTOCLAIM). */
export const CLAIM_MIN_IDLE_MS = 30_000;
const BLOCK_MS = 1_000;
/**
 * Entries drained per XREADGROUP. Must be >= the per-room player cap: at
 * ROUND_STARTED every surviving player answers within the same few ms, so a
 * whole round's commands land in the stream as one burst. A batch smaller
 * than the roster splits that burst across consecutive reads, and the last
 * player's ANSWER_RESULT is delayed by every read in between.
 */
const BATCH = 128;
/**
 * Cap on entries drained per XAUTOCLAIM sweep inside one `pollOnce`. Once
 * the cap is hit, the remaining cursor is left for the next poll so the
 * read loop can pick up new entries instead of starving `xreadgroup`.
 */
const MAX_SWEEP_ENTRIES = BATCH * 4;
/**
 * Safety-net cadence only. The read loop re-arms itself as soon as an
 * iteration completes (see schedulePoll), so this timer exists to restart a
 * loop that bailed out early — it is NOT what drives steady-state reads.
 */
const POLL_INTERVAL_MS = 250;
/**
 * XAUTOCLAIM is the failover takeover path: it only matters once a dead
 * owner's entries have gone CLAIM_MIN_IDLE_MS (30s) untouched. Running it
 * before every read added a Redis round trip to the answer hot path for no
 * benefit, so it gets its own much slower cadence.
 */
const CLAIM_INTERVAL_MS = 5_000;
/**
 * An iteration that returns faster than this consumed no blocking window —
 * the reader pool was saturated, the signal aborted, or Redis errored.
 * Re-arming on such an iteration would spin the event loop, so those fall
 * back to the safety-net tick instead.
 */
const MIN_BLOCKING_ITERATION_MS = BLOCK_MS / 2;

interface Registration {
  server: Server;
  abort: AbortController;
  /** Epoch ms of the last XAUTOCLAIM sweep; 0 = never swept. */
  lastClaimAt: number;
  /** True while initial xgroupCreate is still in flight so dispatchPolls skips premature reads. */
  initializing?: boolean;
  /** Set after an ambiguous/failed xreadgroup so the PEL is drained with minIdleMs=0 before reading `>` again. */
  needsPelDrain: boolean;
  /**
   * Unfinished entries from a batch that hit RETRY, kept in stream order so
   * subsequent polls retry them BEFORE reading newer `>` entries (preserving
   * FIFO ordering across batches, e.g. `player_reconnect` before `submit_answer`).
   * Cleared on deregisterMatch; unacked entries remain durably in Redis PEL.
   */
  retryQueue: StreamEntry[];
}

@Injectable()
export class MatchCommandService implements OnModuleDestroy {
  private readonly logger = new Logger(MatchCommandService.name);
  private dispatcher: CommandDispatcher | null = null;
  private sideEffects: CommandSideEffects | null = null;
  private readonly registered = new Map<string, Registration>();
  private readonly inFlight = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastDeadLetterSweepAt = 0;

  constructor(
    private readonly redis: RedisService,
    private readonly matchService: MatchService,
    private readonly ownership: MatchOwnershipService,
    private readonly cluster: ClusterService,
  ) {}

  /** Wire the fenced side effects (ANSWER_RESULT publish + early-termination). */
  setSideEffects(sideEffects: CommandSideEffects): void {
    this.sideEffects = sideEffects;
  }

  onModuleDestroy(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const reg of this.registered.values()) reg.abort.abort();
    this.registered.clear();
  }

  streamKey(matchId: string): string {
    return `match:cmd:${matchId}`;
  }

  private get consumer(): string {
    return this.cluster.nodeId;
  }

  /** Node identifier stamped on forwarded command envelopes. */
  getNodeId(): string {
    return this.cluster.nodeId;
  }

  /** Wire the authoritative apply dispatcher (B4b/B5). */
  setDispatcher(dispatcher: CommandDispatcher): void {
    this.dispatcher = dispatcher;
  }

  /**
   * Sender (ANY node): durable append. Returns once the XADD is persisted — the
   * envelope is the durable record, written before any apply/broadcast.
   * Best-effort EXPIRE ensures a late XADD that lands after terminal
   * disposeStream cannot leave an unconsumed stream behind forever.
   */
  async forward(env: CommandEnvelope): Promise<void> {
    await this.redis.xadd(
      this.streamKey(env.matchId),
      JSON.stringify(env),
      CMD_STREAM_TTL_SEC,
    );
  }

  /**
   * Bounded poll waiting for the owner to record `eventId` in `appliedSetKey`.
   * Used by reconnect sync so the emitted SNAPSHOT reflects the owner's
   * persisted state rather than racing ahead of `player_reconnect`.
   * Returns `true` if applied within `timeoutMs`, `false` otherwise.
   */
  async waitForApplied(
    matchId: string,
    eventId: string,
    timeoutMs = 500,
    pollIntervalMs = 25,
  ): Promise<boolean> {
    const applied = appliedSetKey(matchId);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        if (await this.redis.sismember(applied, eventId)) {
          return true;
        }
      } catch (err) {
        this.logger.warn(
          `waitForApplied: dedup read failed for ${matchId}/${eventId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return false;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(pollIntervalMs, remaining));
        timer.unref?.();
      });
    }
  }

  /**
   * Owner: register a match's stream with the shared poll set (creating the
   * consumer group if absent) when this node acquires the lease. Idempotent.
   */
  async registerMatch(matchId: string, server: Server): Promise<void> {
    const existing = this.registered.get(matchId);
    if (existing) {
      existing.server = server;
      return;
    }
    const reg: Registration = {
      server,
      abort: new AbortController(),
      lastClaimAt: 0,
      initializing: true,
      needsPelDrain: false,
      retryQueue: [],
    };
    this.registered.set(matchId, reg);
    try {
      await this.redis.xgroupCreate(this.streamKey(matchId), OWNER_GROUP, {
        mkStream: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("BUSYGROUP")) {
        if (this.registered.get(matchId) === reg) {
          this.registered.delete(matchId);
        }
        this.logger.error(
          `registerMatch: xgroupCreate failed for ${matchId}: ${msg}`,
        );
        throw err;
      }
      this.logger.debug(
        `registerMatch: consumer group already exists for ${matchId}`,
      );
    }
    if (this.registered.get(matchId) !== reg || reg.abort.signal.aborted) {
      return;
    }
    reg.initializing = false;
    this.ensurePolling();
  }

  /** Deregister on release / lease loss — aborts any in-flight blocked read. */
  deregisterMatch(matchId: string): void {
    const reg = this.registered.get(matchId);
    if (reg) {
      reg.abort.abort();
      this.registered.delete(matchId);
    }
    if (this.registered.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private ensurePolling(): void {
    if (this.pollTimer) {
      this.dispatchPolls();
      return;
    }
    this.pollTimer = setInterval(() => this.dispatchPolls(), POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
    // Start reading now instead of waiting out the first tick. setInterval
    // does not fire at t=0, so deferring here charged the very first round of
    // every match a full POLL_INTERVAL_MS before its answers were even read.
    this.dispatchPolls();
  }

  private dispatchPolls(): void {
    for (const [matchId, reg] of this.registered) {
      if (reg.initializing) continue;
      this.schedulePoll(matchId, reg);
    }
  }

  /**
   * Run one read iteration for a match and, on completion, immediately start
   * the next one. XREADGROUP already blocks (BLOCK_MS), so this is a
   * continuously-listening consumer rather than a busy loop — and, unlike a
   * fixed-interval poll, it leaves no window in which nothing is attached to
   * the stream. That window was the bulk of observed answer latency: commands
   * sat in the stream waiting for a timer rather than for Redis or CPU.
   *
   * The reader is acquired and released inside each xreadgroup call, so a node
   * owning more matches than BLOCKING_READER_POOL_MAX still round-robins
   * through the pool instead of starving the matches that lost the race.
   */
  private schedulePoll(matchId: string, reg: Registration): void {
    if (this.inFlight.has(matchId)) return;
    if (reg.initializing) return;
    if (reg.abort.signal.aborted) return;
    if (this.registered.get(matchId) !== reg) return;

    this.inFlight.add(matchId);
    const startedAt = Date.now();
    void this.pollOnce(matchId, reg.server, reg.abort.signal)
      .then(
        (processed) =>
          processed > 0 || Date.now() - startedAt >= MIN_BLOCKING_ITERATION_MS,
        () => false,
      )
      .then((rearm) => {
        this.inFlight.delete(matchId);
        if (!rearm) return;
        const current = this.registered.get(matchId);
        if (current) this.schedulePoll(matchId, current);
      });
  }

  /**
   * One read iteration for a match. XAUTOCLAIM (takeover of idle pending
   * entries left by a dead owner's consumer — plain XREADGROUP ... > would
   * miss them) runs at most every CLAIM_INTERVAL_MS; new entries are read on
   * every iteration. Both are processed in stream order.
   *
   * Returns the number of entries processed, which schedulePoll uses to tell
   * "did real work, come straight back" from "returned without ever blocking".
   */
  async pollOnce(
    matchId: string,
    server: Server,
    signal?: AbortSignal,
  ): Promise<number> {
    const stream = this.streamKey(matchId);
    const counter = { processed: 0 };
    const reg = this.registered.get(matchId);
    let xreadgroupStarted = false;
    let readAmbiguous = false;
    try {
      if (reg && reg.retryQueue.length > 0) {
        const pending = reg.retryQueue;
        const { processed, retryRemaining } = await this.processEntryBatch(
          matchId,
          pending,
          server,
          signal,
          counter,
        );
        if (this.registered.get(matchId) === reg) {
          reg.retryQueue = retryRemaining;
        }
        // Still blocked on a RETRY entry — do not read newer `>` entries and
        // return 0 so schedulePoll falls back to POLL_INTERVAL_MS backoff.
        if (retryRemaining.length > 0) {
          return 0;
        }
        if (signal?.aborted) return processed;
      }

      await this.claimIdleEntries(matchId, stream, server, signal, counter);
      if (signal?.aborted) return counter.processed;
      if (
        reg &&
        this.registered.get(matchId) === reg &&
        (reg.retryQueue.length > 0 ||
          reg.lastClaimAt === 0 ||
          reg.needsPelDrain)
      ) {
        return reg.retryQueue.length > 0 ? 0 : counter.processed;
      }

      xreadgroupStarted = true;
      const entries = await this.redis.xreadgroup(
        OWNER_GROUP,
        this.consumer,
        stream,
        BATCH,
        BLOCK_MS,
        signal,
        {
          onAmbiguous: () => {
            readAmbiguous = true;
          },
        },
      );
      if (readAmbiguous) {
        if (
          reg &&
          this.registered.get(matchId) === reg &&
          !signal?.aborted &&
          !reg.abort.signal.aborted
        ) {
          reg.needsPelDrain = true;
        }
        return 0;
      }
      const { retryRemaining } = await this.processEntryBatch(
        matchId,
        entries,
        server,
        signal,
        counter,
      );
      if (
        reg &&
        this.registered.get(matchId) === reg &&
        retryRemaining.length > 0
      ) {
        reg.retryQueue = retryRemaining;
        return 0;
      }
    } catch (err) {
      if (
        xreadgroupStarted &&
        reg &&
        this.registered.get(matchId) === reg &&
        !signal?.aborted &&
        !reg.abort.signal.aborted
      ) {
        reg.needsPelDrain = true;
      }
      this.logger.warn(
        `pollOnce failed for ${matchId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    return counter.processed;
  }

  private async claimIdleEntries(
    matchId: string,
    stream: string,
    server: Server,
    signal?: AbortSignal,
    counter?: { processed: number },
  ): Promise<number> {
    const reg = this.registered.get(matchId);
    if (
      !reg ||
      (!reg.needsPelDrain &&
        reg.lastClaimAt !== 0 &&
        Date.now() - reg.lastClaimAt < CLAIM_INTERVAL_MS)
    ) {
      return 0;
    }
    // On initial registration / takeover (lastClaimAt === 0) or after an
    // ambiguous/failed xreadgroup (needsPelDrain), claim with minIdleMs=0 so
    // young pending entries are recovered and retried BEFORE reading newer `>`
    // entries. eventId dedup guarantees safe redelivery.
    const minIdleMs =
      reg.lastClaimAt === 0 || reg.needsPelDrain ? 0 : CLAIM_MIN_IDLE_MS;
    const { processed, drained } = await this.claimIdlePage(
      matchId,
      stream,
      server,
      "0-0",
      0,
      signal,
      counter,
      minIdleMs,
      reg,
    );
    if (drained && !reg.abort.signal.aborted && !signal?.aborted) {
      reg.lastClaimAt = Date.now();
      reg.needsPelDrain = false;
    }
    return processed;
  }

  private async claimIdlePage(
    matchId: string,
    stream: string,
    server: Server,
    cursor: string,
    processed: number,
    signal?: AbortSignal,
    counter?: { processed: number },
    minIdleMs = CLAIM_MIN_IDLE_MS,
    expectedReg?: Registration,
  ): Promise<{ processed: number; drained: boolean }> {
    const remaining = MAX_SWEEP_ENTRIES - processed;
    if (signal?.aborted || remaining <= 0) {
      return { processed, drained: false };
    }
    const { nextCursor, claimed } = await this.redis.xautoclaim(
      stream,
      OWNER_GROUP,
      this.consumer,
      minIdleMs,
      cursor,
      Math.min(BATCH, remaining),
    );
    let nextProcessed = processed;
    if (claimed.length > 0) {
      const batch = await this.processEntryBatch(
        matchId,
        claimed,
        server,
        signal,
        counter,
      );
      nextProcessed += batch.processed;
      if (batch.retryRemaining.length > 0) {
        const reg = this.registered.get(matchId);
        if (
          reg &&
          (!expectedReg || reg === expectedReg) &&
          !signal?.aborted &&
          !reg.abort.signal.aborted
        ) {
          reg.retryQueue = batch.retryRemaining;
        }
        return { processed: nextProcessed, drained: false };
      }
    }
    if (nextCursor === "0-0" || nextProcessed >= MAX_SWEEP_ENTRIES) {
      return { processed: nextProcessed, drained: nextCursor === "0-0" };
    }
    return this.claimIdlePage(
      matchId,
      stream,
      server,
      nextCursor,
      nextProcessed,
      signal,
      counter,
      minIdleMs,
      expectedReg,
    );
  }

  /**
   * Process a batch of stream entries sequentially to preserve per-match FIFO
   * command ordering without awaiting inside a loop. Stops at the first RETRY
   * outcome and returns the un-acked entry plus all trailing entries so later
   * commands (e.g. `submit_answer`) never leapfrog a pending `player_reconnect`.
   */
  private async processEntryBatch(
    matchId: string,
    entries: StreamEntry[],
    server: Server,
    signal?: AbortSignal,
    counter?: { processed: number },
  ): Promise<{ processed: number; retryRemaining: StreamEntry[] }> {
    let processed = 0;
    let retryRemaining: StreamEntry[] = [];
    let halted = false;
    await entries.reduce<Promise<void>>(async (chain, entry, index) => {
      await chain;
      if (halted || signal?.aborted) return;
      let outcome: CommandOutcome;
      try {
        outcome = await this.processEntry(matchId, entry, server);
      } catch (err) {
        this.logger.warn(
          `processEntry failed for ${matchId}/${entry.id} (queued for retry): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        halted = true;
        retryRemaining = entries.slice(index);
        return;
      }
      if (outcome === "RETRY") {
        halted = true;
        retryRemaining = entries.slice(index);
        return;
      }
      processed++;
      if (counter) counter.processed++;
    }, Promise.resolve());
    return { processed, retryRemaining };
  }

  /**
   * Validate → apply → ack. An entry that fails validation is dead-lettered
   * (and only then XACK'd + XDEL'd); a valid entry is applied and XACK'd on any
   * non-RETRY outcome. A RETRY (lease lost mid-apply, or no dispatcher yet) is
   * left in the PEL for the next owner to reprocess — never acked.
   */
  async processEntry(
    matchId: string,
    entry: StreamEntry,
    server: Server,
  ): Promise<CommandOutcome> {
    const stream = this.streamKey(matchId);
    const env = this.parseAndValidate(entry.data, matchId);
    if (!env) {
      const persisted = await this.deadLetterEntry(matchId, entry);
      if (persisted) {
        await this.redis.xack(stream, OWNER_GROUP, entry.id);
        await this.redis.xdel(stream, entry.id);
        return "DUPLICATE_SUBMISSION";
      }
      // else: leave in the PEL for retry — never ack an unpersisted bad entry.
      return "RETRY";
    }
    const outcome = await this.apply(env, server);
    if (outcome !== "RETRY") {
      await this.redis.xack(stream, OWNER_GROUP, entry.id);
    }
    return outcome;
  }

  /**
   * NARROW BOUNDARY: accepts ONLY a submit_answer envelope. The compiler
   * rejects a player_disconnect envelope here at compile time, so a disconnect
   * can never reach the submit-answer apply. Forwarded disconnects go through
   * the private `apply` from the consumer's dispatch.
   */
  async applySubmitAnswer(
    env: CommandEnvelope<SubmitAnswerBody>,
    server: Server,
  ): Promise<CommandOutcome> {
    return this.apply(env, server);
  }

  /**
   * Authoritative apply. Re-checks the CURRENT ownership snapshot and aborts
   * without ack (RETRY) when the lease is lost, so a stale owner never applies.
   * The typed outcome (APPLIED / DUPLICATE_EVENT / DUPLICATE_SUBMISSION / RETRY)
   * comes from the dispatcher's fenced CAS.
   */
  private async apply(
    env: CommandEnvelope,
    server: Server,
  ): Promise<CommandOutcome> {
    const owner = this.ownership.currentFence(env.matchId);
    if (owner == null) return "RETRY"; // lease lost → do NOT ack
    // Test hook (B4a): an explicitly injected dispatcher wins.
    if (this.dispatcher) return this.dispatcher(env, owner, server);
    return this.dispatchBuiltin(env, owner, server);
  }

  /** Route a validated envelope to its authoritative handler by body type. */
  private async dispatchBuiltin(
    env: CommandEnvelope,
    owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    if (env.body.type === "submit_answer") {
      if (!this.sideEffects) return "RETRY"; // side effects not wired yet
      return this.applyAnswerAuthoritative(
        env as CommandEnvelope<SubmitAnswerBody>,
        owner,
        server,
      );
    }
    // card_pick / card_play → owner-only authoritative apply (sub-task D).
    // Both run inside the same owner-serialised consumer path as
    // submit_answer, so two blind writes on two nodes can never both
    // commit a CARD_PICKED / CARD_RESOLVED event. The apply methods
    // do their own persistence + broadcast; no `sideEffects` hook is
    // needed because the owner is already the single writer.
    if (env.body.type === "card_pick") {
      return this.applyCardPickAuthoritative(
        env as CommandEnvelope<CardPickBody>,
        owner,
        server,
      );
    }
    if (env.body.type === "card_play") {
      return this.applyCardPlayAuthoritative(
        env as CommandEnvelope<CardPlayBody>,
        owner,
        server,
      );
    }
    if (env.body.type === "vote_ban_topic") {
      return this.applyVoteBanTopicAuthoritative(
        env as CommandEnvelope<VoteBanTopicBody>,
        owner,
        server,
      );
    }
    if (env.body.type === "player_reconnect") {
      return this.applyReconnectAuthoritative(
        env as CommandEnvelope<PlayerReconnectBody>,
      );
    }
    // player_disconnect → B5 (optional until wired). eventId dedup mirrors
    // submit_answer so a redelivery / XAUTOCLAIM of an already-applied
    // disconnect is acked without re-broadcasting PLAYER_LEFT.
    if (
      env.body.type === "player_disconnect" &&
      this.sideEffects?.handlePlayerDisconnect
    ) {
      return this.applyDisconnectAuthoritative(env, owner, server);
    }
    if (
      env.body.type === "force_finish_match" &&
      this.sideEffects?.handleForceFinishMatch
    ) {
      return this.applyForceFinishAuthoritative(
        env as CommandEnvelope<ForceFinishMatchBody>,
        owner,
        server,
      );
    }
    return "RETRY";
  }

  private async applyForceFinishAuthoritative(
    env: CommandEnvelope<ForceFinishMatchBody>,
    owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyForceFinishCommand(
      this.authoritativeContext(),
      env,
      owner,
      server,
    );
  }

  /**
   * B4b authoritative reconnect apply. eventId-deduped so a redelivery of an
   * already-applied reconnect is an ackable no-op.
   */
  private async applyReconnectAuthoritative(
    env: CommandEnvelope<PlayerReconnectBody>,
  ): Promise<CommandOutcome> {
    return applyReconnectCommand(this.authoritativeContext(), env);
  }

  /**
   * B5 authoritative disconnect apply. eventId-deduped so a redelivery of an
   * already-applied disconnect is an ackable no-op (no second PLAYER_LEFT).
   * Unlike submit_answer there is no heal step — the first owner already
   * broadcast, and a second emit would be a false leave.
   */
  private async applyDisconnectAuthoritative(
    env: CommandEnvelope,
    owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyDisconnectCommand(
      this.authoritativeContext(),
      env,
      owner,
      server,
    );
  }

  /**
   * The authoritative single-writer answer apply (B4b). Reached by BOTH the
   * owner-local forwarded command and any node's forwarded command through the
   * one consumer path, so there is one ordering + ack path. The per-match
   * consumer serialises entries, and only the current owner (currentFence != null
   * + fenced persist) mutates match:state — so two answers on two nodes can
   * never both blind-write. Outcome contract drives XACK vs retry:
   *   - APPLIED               — persisted; canonical ANSWER_RESULT emitted.
   *   - DUPLICATE_EVENT       — same eventId already applied, or same submissionId
   *                            already in SM (incomplete prior attempt); heal + ack.
   *   - DUPLICATE_SUBMISSION  — late/stale command that can never apply; ack no-op.
   *   - RETRY                 — lease lost / stale fence / persist failed; NOT acked.
   */
  async applyAnswerAuthoritative(
    env: CommandEnvelope<SubmitAnswerBody>,
    _owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyAnswerCommand(this.authoritativeContext(), env, server);
  }

  /**
   * Build and return an `AuthoritativeCommandContext` snapshot from the
   * service's existing dependencies. Performs no validation, no fence checks,
   * and no duplicate-recovery logic — those live in the individual `apply…`
   * methods (see `recoverDuplicateAnswer` for the DUPLICATE_EVENT path and
   * the fence-revalidation rules used before each side effect).
   */
  private authoritativeContext(): AuthoritativeCommandContext {
    return {
      redis: this.redis,
      matchService: this.matchService,
      ownership: this.ownership,
      sideEffects: this.sideEffects,
      logger: this.logger,
    };
  }

  /**
   * Owner-side authoritative apply for `card_pick` envelopes. Symmetric with
   * `applyAnswerAuthoritative`: eventId dedup → state machine mutate →
   * fenced persist → broadcast → mark applied. State-machine validation
   * failures (CARD_NOT_IN_HAND, etc.) and stale-active checks are acked as
   * `DUPLICATE_SUBMISSION` so the stream entry never loops.
   */
  private async applyCardPickAuthoritative(
    env: CommandEnvelope<CardPickBody>,
    _owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyCardPickCommand(this.authoritativeContext(), env, server);
  }

  /**
   * Owner-side authoritative apply for `card_play` envelopes. The full
   * authoritative path runs here in ONE serialised consumer step: read
   * current round / AOE count → validate card command → resolve effect
   * → expand targets → state machine playCard → fenced persist →
   * broadcast sanitized to room + full to each target → mark applied.
   *
   * Returning `DUPLICATE_SUBMISSION` on validation / state-machine
   * rejection mirrors `applyAnswerAuthoritative`: stale / late / illegal
   * commands ack no-op so the stream entry never loops. Fenced-persist
   * failure returns `RETRY` so the next owner reprocesses.
   */
  private async applyCardPlayAuthoritative(
    env: CommandEnvelope<CardPlayBody>,
    _owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyCardPlayCommand(this.authoritativeContext(), env, server);
  }

  /**
   * Owner-side authoritative apply for `vote_ban_topic` envelopes.
   * eventId dedup → state machine mutate → fenced persist → emit summary → mark applied.
   */
  async applyVoteBanTopicAuthoritative(
    env: CommandEnvelope<VoteBanTopicBody>,
    _owner: { fence: number; leaseValue: string },
    server: Server,
  ): Promise<CommandOutcome> {
    return applyVoteBanTopicCommand(this.authoritativeContext(), env, server);
  }
  /**
   * Runtime schema validation. Returns the typed envelope, or null when the
   * payload is unparseable / wrong schema / mismatched matchId / bad body — the
   * caller dead-letters a null.
   */
  parseAndValidate(
    data: string,
    streamMatchId: string,
  ): CommandEnvelope | null {
    try {
      const raw: unknown = JSON.parse(data);
      const parsed = commandEnvelopeSchema.safeParse(raw);
      if (!parsed.success || parsed.data.matchId !== streamMatchId) {
        return null;
      }
      return parsed.data as CommandEnvelope;
    } catch {
      return null;
    }
  }

  /**
   * Persist an invalid command entry to the command dead-letter store before it
   * is acked/deleted, so a malformed entry is never silently dropped. Returns
   * true only when the persistence succeeded (the caller acks/dels only then).
   */
  private async deadLetterEntry(
    matchId: string,
    entry: StreamEntry,
  ): Promise<boolean> {
    try {
      await this.redis.sadd(CMD_DEAD_LETTER_SET, matchId);
      await this.redis.set(
        `${CMD_DEAD_LETTER_PREFIX}${matchId}:${entry.id}`,
        entry.data,
        CMD_DEAD_LETTER_TTL_SEC,
      );
      await this.boundDeadLetterSetBestEffort();
      this.logger.warn(
        `dead-lettered invalid command entry ${entry.id} on match:cmd:${matchId}`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `deadLetterEntry: failed to persist ${entry.id} for ${matchId} (left in PEL): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  /**
   * Keep the ops-facing dead-letter index set bounded by sliding TTL and a
   * periodic hard cardinality cap so malformed-command spikes cannot grow
   * `match:cmd:dead-letter` unboundedly. Best-effort: never flips a persisted
   * dead-letter entry back to retry.
   */
  private async boundDeadLetterSetBestEffort(): Promise<void> {
    if (typeof this.redis.getClient !== "function") return;
    const client = this.redis.getClient();
    if (!client) return;
    try {
      if (typeof client.expire === "function") {
        await client.expire(CMD_DEAD_LETTER_SET, CMD_DEAD_LETTER_TTL_SEC);
      }
      const now = Date.now();
      if (
        now - this.lastDeadLetterSweepAt <
        CMD_DEAD_LETTER_SWEEP_INTERVAL_MS
      ) {
        return;
      }
      if (
        typeof client.scard === "function" &&
        typeof client.spop === "function"
      ) {
        // Best-effort approximate trim across nodes; advance cooldown only
        // after Redis responds so a transient error doesn't mute sweeps for 1h.
        const count = await client.scard(CMD_DEAD_LETTER_SET);
        if (count > CMD_DEAD_LETTER_MAX_MATCHES) {
          const excess = count - CMD_DEAD_LETTER_MAX_MATCHES;
          await client.spop(CMD_DEAD_LETTER_SET, excess);
          this.logger.warn(
            `boundDeadLetterSet: trimmed ${excess} entries from ${CMD_DEAD_LETTER_SET} (cap=${CMD_DEAD_LETTER_MAX_MATCHES})`,
          );
        }
        this.lastDeadLetterSweepAt = now;
      }
    } catch (err) {
      this.logger.warn(
        `boundDeadLetterSet failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Delete the stream + the applied-eventId dedup set on match finish. */
  async disposeStream(matchId: string): Promise<void> {
    try {
      await this.redis.xdelStream(this.streamKey(matchId));
      await this.redis.del(appliedSetKey(matchId));
    } catch (err) {
      this.logger.warn(
        `disposeStream failed for ${matchId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/** Ops-facing set of matches with a dead-lettered command entry. */
export const CMD_DEAD_LETTER_SET = "match:cmd:dead-letter";
const CMD_DEAD_LETTER_PREFIX = "match:cmd:dead-letter:";
const CMD_DEAD_LETTER_TTL_SEC = 604_800; // 7d, matches other dead-letter retention
const CMD_STREAM_TTL_SEC = 86_400; // 24h safety TTL for late XADD after disposeStream
export const CMD_DEAD_LETTER_MAX_MATCHES = 1_000;
const CMD_DEAD_LETTER_SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1h

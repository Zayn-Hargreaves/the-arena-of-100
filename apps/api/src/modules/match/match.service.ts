// ============================================================
// Match Service - Match Management Logic
// ============================================================

import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { RoomCacheStore } from "../room/room-cache.store";
import { MatchOwnershipService } from "./match-ownership.service";
import { ownerKey, fenceKey } from "./match-ownership.store";
import { releaseRoomBotReservationsBestEffort } from "../matchmaking/bot-reservation.store";
import {
  MatchStateMachine,
  calculateMultiplayerElo,
  assignPlacements,
  type EloPlayerInput,
} from "@arena/game-core";
import {
  MatchStatus,
  MatchEventType,
  RoomStatus,
  PlayerStatus,
  ErrorCode,
  DEFAULT_ELO,
  type CardEffectEvent,
  type ClassAssignedEvent,
  type PlayerInfo,
  type AnswerState,
  RoomError,
} from "@arena/shared";

/** Bootstrap revision for the fenced match:state CAS (B2c). */
const INITIAL_STATE_REVISION = 0;
const STATE_TTL_SEC = 86400; // 24h
export const MATCH_CACHE_TTL_SEC = 5; // 5s short-lived read cache to absorb DB spikes

/**
 * Atomic Lua script to increment match generation counter and set expiration TTL.
 * ARGV[1] carries the TTL in seconds (must be at least MATCH_CACHE_TTL_SEC).
 * Returns the incremented generation counter.
 */
export const INCR_MATCH_GENERATION_SCRIPT = `
local v = redis.call('incr', KEYS[1])
redis.call('expire', KEYS[1], tonumber(ARGV[1]))
return v
`;
const INCR_MATCH_GENERATION_COMMAND = "incrMatchGeneration";
const registeredIncrGenClients = new WeakSet<object>();

function ensureIncrMatchGenerationCommand(client: unknown): client is {
  incrMatchGeneration: (key: string, ttlSec: string) => Promise<unknown>;
} {
  if (!client || typeof client !== "object") return false;
  if (registeredIncrGenClients.has(client)) return true;
  const candidate = client as {
    defineCommand?: (
      name: string,
      def: { lua: string; numberOfKeys: number },
    ) => void;
    [INCR_MATCH_GENERATION_COMMAND]?: unknown;
  };
  if (typeof candidate.defineCommand !== "function") {
    return false;
  }
  candidate.defineCommand(INCR_MATCH_GENERATION_COMMAND, {
    lua: INCR_MATCH_GENERATION_SCRIPT,
    numberOfKeys: 1,
  });
  if (typeof candidate[INCR_MATCH_GENERATION_COMMAND] !== "function") {
    return false;
  }
  registeredIncrGenClients.add(client);
  return true;
}

export const STATE_MACHINE_CACHE_MAX_SIZE = 500;
export const STATE_MACHINE_CACHE_TTL_MS = 30 * 60 * 1000;
export const BOOTSTRAP_PIN_TTL_MS = 5 * 60 * 1000;
export const BOT_PLAYER_IDS_CACHE_MAX_SIZE = 500;
export const BOT_PLAYER_IDS_CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Atomic Lua script to delete canonical match state + revision ONLY when no
 * owner lease exists. Returns 1 when deleted, 0 when an active owner lease
 * must be preserved.
 */
export const DELETE_MATCH_STATE_IF_UNOWNED_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
redis.call('DEL', KEYS[2])
redis.call('DEL', KEYS[3])
redis.call('DEL', KEYS[4])
return 1
`;

const MAX_GENERATION_INVALIDATION_ATTEMPTS = 5;
export const GENERATION_INVALIDATION_TIMEOUT_MS = 2_000;

export const stateKey = (matchId: string): string => `match:state:${matchId}`;
export const revisionKey = (matchId: string): string =>
  `match:state-revision:${matchId}`;
export const answerHashKey = (matchId: string): string =>
  `match:answers:${matchId}`;
export const matchCacheKey = (matchId: string): string =>
  `cache:match:v2:${matchId}`;
export const matchRoomCacheKey = (matchId: string): string =>
  `cache:match:room:${matchId}`;
export const matchGenerationKey = (matchId: string): string =>
  `match:gen:${matchId}`;

type DateInput = string | number | Date;

function restoreMatchDates<T>(data: T): T {
  if (!data || typeof data !== "object") return data;
  const match = data as Record<string, unknown>;
  return {
    ...match,
    startedAt: match.startedAt ? new Date(match.startedAt as DateInput) : null,
    endedAt: match.endedAt ? new Date(match.endedAt as DateInput) : null,
    createdAt: match.createdAt
      ? new Date(match.createdAt as DateInput)
      : undefined,
    rounds: Array.isArray(match.rounds)
      ? match.rounds.map((r: Record<string, unknown>) => ({
          ...r,
          startedAt: r.startedAt ? new Date(r.startedAt as DateInput) : null,
          endedAt: r.endedAt ? new Date(r.endedAt as DateInput) : null,
        }))
      : [],
    answers: Array.isArray(match.answers) ? match.answers : [],
  } as T;
}

export type MatchWithDetails = Prisma.MatchGetPayload<{
  include: {
    players: {
      include: {
        user: { select: { id: true; username: true; avatar: true } };
      };
    };
    rounds: true;
    answers: {
      select: {
        userId: true;
        isCorrect: true;
        responseTimeMs: true;
        roundId: true;
      };
    };
  };
}>;

export interface MatchResultPlayerDto {
  userId: string;
  score: number;
  rank: number | null;
  placement: number | null;
  eloBefore: number | null;
  eloAfter: number | null;
  eloDelta: number | null;
  user: {
    id: string;
    username: string;
    avatar: string | null;
  } | null;
}

export interface MatchResultDto {
  winnerId: string | null;
  status: string;
  rounds: Array<{ id: string; roundNo: number }>;
  answers: Array<{
    userId: string;
    roundId: string;
    isCorrect: boolean;
    responseTimeMs: number;
  }>;
  players: MatchResultPlayerDto[];
}

/** Outcome of a canonical persist. BLIND = non-owned/legacy path (unfenced,
 *  pre-B4 behavior); RETRY = fenced CAS rejected (lost ownership). */
export type PersistOutcome = "APPLIED" | "RETRY" | "BLIND";

@Injectable()
export class MatchService implements OnModuleDestroy {
  private readonly logger = new Logger(MatchService.name);
  private readonly stateMachines = new Map<string, MatchStateMachine>();
  private readonly stateMachineLastAccess = new Map<string, number>();
  private readonly bootstrapPinnedMatches = new Map<string, number>();
  // Per-match state revision this node has applied (B2c fenced CAS), BOUND to
  // the ownership fence it was written under. A cached revision is only valid
  // for its own ownership epoch: after a takeover / handoff the fence advances
  // and the persisted revision may have moved past our cached value, so a
  // revision from a stale fence must be discarded (reloaded from Redis) rather
  // than fed into the CAS — otherwise every persist RETRYs forever.
  private readonly revisions = new Map<
    string,
    { fence: number; revision: number }
  >();
  // Per-match serialization for the fenced persist path. Concurrent persists
  // for the same match (e.g. a disconnect handler racing a round timer) would
  // otherwise both read the same expected revision and the loser's CAS would
  // spuriously RETRY, dropping a legitimate owner's canonical write.
  private readonly persistChains = new Map<string, Promise<void>>();
  private readonly botPlayerIdsCache = new Map<string, Set<string>>();
  private readonly botPlayerIdsLastAccess = new Map<string, number>();
  private cacheSweepTimer: NodeJS.Timeout | null = null;
  private readonly pendingGenerationInvalidations = new Set<string>();
  private readonly invalidationTimers = new Map<string, NodeJS.Timeout>();
  private readonly invalidationEpochs = new Map<string, number>();
  private nextInvalidationEpoch = 0;
  private isDestroyed = false;

  private readonly roomCache: RoomCacheStore;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly matchOwnership: MatchOwnershipService,
  ) {
    this.roomCache = new RoomCacheStore(redis);
  }

  // Create match from room
  async createMatch(roomId: string) {
    // Get room with players
    const room = await this.prisma.room.findUnique({
      where: { id: roomId },
      include: {
        players: {
          include: { user: { select: { id: true, username: true } } },
        },
      },
    });

    if (!room) {
      throw new NotFoundException(ErrorCode.ROOM_NOT_FOUND);
    }

    if (room.players.length < 2) {
      throw new RoomError(ErrorCode.NOT_ENOUGH_PLAYERS);
    }

    // Create player records
    const playerInfos: PlayerInfo[] = room.players.map((p) => ({
      id: p.user.id,
      name: p.user.username,
      status: PlayerStatus.ACTIVE,
      score: 0,
      totalResponseTimeMs: 0,
      correctAnswers: 0,
      isOnline: true,
    }));

    // Atomically create match, match players, and update room status so a
    // partial DB failure cannot leave an orphaned Match row.
    const txResult = await this.prisma.$transaction(async (tx) => {
      const created = await tx.match.create({
        data: {
          roomId: room.id,
          status: MatchStatus.CREATED,
        },
      });

      await tx.matchPlayer.createMany({
        data: room.players.map((p) => ({
          matchId: created.id,
          userId: p.user.id,
        })),
      });

      const updatedRoom = await tx.room.update({
        where: { id: roomId },
        data: {
          status: RoomStatus.STARTING,
          currentMatchId: created.id,
        },
        select: { code: true },
      });

      return { created, updatedRoom };
    });
    const match = txResult.created;
    const updatedRoom = txResult.updatedRoom;

    // Initialize state machine only after the DB transaction commits.
    // Pin as bootstrap until Redis holds a copy so a full owned cache (500)
    // cannot immediately evict the newly created match before its first persist.
    const stateMachine = new MatchStateMachine(match.id, roomId, playerInfos);
    this.bootstrapPinnedMatches.set(match.id, Date.now());
    this.setCachedStateMachine(match.id, stateMachine);

    try {
      await Promise.all([
        this.roomCache.invalidateRoomDetails(roomId, updatedRoom?.code),
        this.roomCache.invalidatePublicRooms(),
      ]);
    } catch (error) {
      // DB transaction already committed (Match row + Room.status=STARTING +
      // currentMatchId). Throwing here would hide `match` from launchRoomMatch
      // and skip orphaned-match rollback, stranding the room in STARTING.
      this.logger.warn(
        `Failed to invalidate room cache after createMatch for room ${roomId} (match ${match.id})`,
        error,
      );
    }

    // Persist state machine to Redis for crash recovery. This is the explicit
    // bootstrap write: it runs BEFORE ownership is acquired (no owner/fence/
    // revision exists yet), so it is the one path permitted to blind-write
    // canonical match:state.
    try {
      await this.persistStateMachine(match.id, { allowBlindBootstrap: true });
    } catch (error) {
      this.logger.error(
        `Failed to persist state machine to Redis for match ${match.id} — state exists in-memory only`,
        error,
      );
    }

    this.logger.log(`Match created: ${match.id} for room ${roomId}`);
    return match;
  }

  // Lightweight match→room lookup for auth gates that must not load
  // the full state machine (Redis deserialize + answer rehydrate).
  // Cache-first: stateMachines stores the roomId alongside the match,
  // so a hot match avoids a DB round-trip. Falls back to Redis cache,
  // then Prisma on cache miss (e.g. recovery from Redis before this entry exists).
  async getRoomIdByMatchId(matchId: string): Promise<string | undefined> {
    const cached = this.getCachedStateMachine(matchId);
    if (cached) return cached.getState().roomId;

    const cacheKey = matchRoomCacheKey(matchId);
    try {
      const cachedRoomId = await this.redis.get(cacheKey);
      if (cachedRoomId) return cachedRoomId;
    } catch (err) {
      this.logger.warn(`Failed to read match room cache for ${matchId}`, err);
    }

    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { roomId: true },
    });

    if (match?.roomId) {
      try {
        await this.redis.set(cacheKey, match.roomId, MATCH_CACHE_TTL_SEC);
      } catch (err) {
        this.logger.warn(`Failed to set match room cache for ${matchId}`, err);
      }
    }

    return match?.roomId;
  }

  /**
   * Lightweight active match → room lookup for command forwarding gates.
   * Returns `undefined` when the match does not exist or is already FINISHED,
   * so late commands on cold non-owner nodes do not XADD into and recreate a
   * disposed command stream (no TTL). Never hydrates the full state machine.
   */
  async getActiveRoomIdByMatchId(matchId: string): Promise<string | undefined> {
    // Only trust local cached SM when this node owns the match; a non-owner
    // node may hold a stale active SM cached by handleRequestSnapshot (30m TTL)
    // after the owner has already finished the match and disposed its stream.
    if (this.isOwnedMatch(matchId)) {
      const cached = this.getCachedStateMachine(matchId);
      if (cached) {
        const state = cached.getState();
        return state.status === MatchStatus.FINISHED ? undefined : state.roomId;
      }
    }

    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { roomId: true, status: true },
    });
    if (!match?.roomId || match.status === MatchStatus.FINISHED) {
      return undefined;
    }

    // Warm the shared match→room cache for getRoomIdByMatchId; this method
    // intentionally does not trust cachedRoomId alone because the shared key
    // may hold a FINISHED match written by getRoomIdByMatchId or a failed del.
    const cacheKey = matchRoomCacheKey(matchId);
    try {
      await this.redis.set(cacheKey, match.roomId, MATCH_CACHE_TTL_SEC);
    } catch (err) {
      this.logger.warn(`Failed to set match room cache for ${matchId}`, err);
    }

    return match.roomId;
  }

  isOwnedMatch(matchId: string): boolean {
    return this.matchOwnership.getOwnershipSnapshot(matchId) !== undefined;
  }

  private isStateMachinePinned(matchId: string, now = Date.now()): boolean {
    if (this.isOwnedMatch(matchId)) return true;
    const pinnedAt = this.bootstrapPinnedMatches.get(matchId);
    if (pinnedAt === undefined) return false;
    if (now - pinnedAt > BOOTSTRAP_PIN_TTL_MS) {
      this.bootstrapPinnedMatches.delete(matchId);
      return false;
    }
    return true;
  }

  private ensureCacheSweepTimer(): void {
    if (this.cacheSweepTimer || this.isDestroyed) return;
    this.cacheSweepTimer = setInterval(() => {
      this.sweepCacheMaps();
    }, CACHE_SWEEP_INTERVAL_MS);
    this.cacheSweepTimer.unref?.();
  }

  private setCachedStateMachine(matchId: string, sm: MatchStateMachine): void {
    this.stateMachines.delete(matchId);
    this.stateMachines.set(matchId, sm);
    this.stateMachineLastAccess.set(matchId, Date.now());
    this.ensureCacheSweepTimer();
    this.pruneMapCache(
      this.stateMachines,
      this.stateMachineLastAccess,
      STATE_MACHINE_CACHE_MAX_SIZE,
      STATE_MACHINE_CACHE_TTL_MS,
      (id) => this.isStateMachinePinned(id),
    );
  }

  private setCachedBotPlayerIds(matchId: string, botSet: Set<string>): void {
    this.botPlayerIdsCache.delete(matchId);
    this.botPlayerIdsCache.set(matchId, botSet);
    this.botPlayerIdsLastAccess.set(matchId, Date.now());
    this.ensureCacheSweepTimer();
    this.pruneMapCache(
      this.botPlayerIdsCache,
      this.botPlayerIdsLastAccess,
      BOT_PLAYER_IDS_CACHE_MAX_SIZE,
      BOT_PLAYER_IDS_CACHE_TTL_MS,
      (id) => this.isOwnedMatch(id),
    );
  }

  private pruneMapCache<V>(
    map: Map<string, V>,
    lastAccessMap: Map<string, number>,
    maxSize: number,
    ttlMs: number,
    isPinned: (key: string) => boolean,
    now = Date.now(),
  ): void {
    for (const [key, lastAccess] of Array.from(lastAccessMap.entries())) {
      if (!map.has(key)) {
        lastAccessMap.delete(key);
        continue;
      }
      if (!isPinned(key) && now - lastAccess > ttlMs) {
        map.delete(key);
        lastAccessMap.delete(key);
      }
    }

    if (map.size <= maxSize) return;
    for (const key of Array.from(map.keys())) {
      if (map.size <= maxSize) break;
      if (isPinned(key)) continue;
      map.delete(key);
      lastAccessMap.delete(key);
    }
  }

  sweepCacheMaps(now = Date.now()): void {
    this.pruneMapCache(
      this.stateMachines,
      this.stateMachineLastAccess,
      STATE_MACHINE_CACHE_MAX_SIZE,
      STATE_MACHINE_CACHE_TTL_MS,
      (id) => this.isStateMachinePinned(id, now),
      now,
    );
    this.pruneMapCache(
      this.botPlayerIdsCache,
      this.botPlayerIdsLastAccess,
      BOT_PLAYER_IDS_CACHE_MAX_SIZE,
      BOT_PLAYER_IDS_CACHE_TTL_MS,
      (id) => this.isOwnedMatch(id),
      now,
    );
  }

  /**
   * Read an already-hydrated state machine from local memory WITHOUT hitting
   * Redis or DB. Used by non-owner hot paths (e.g. MatchHandler.handleSubmitAnswer)
   * so non-owner nodes never hydrate and retain state machines they do not own.
   */
  getCachedStateMachine(matchId: string): MatchStateMachine | undefined {
    const cached = this.stateMachines.get(matchId);
    if (!cached) return undefined;
    const lastAccess = this.stateMachineLastAccess.get(matchId);
    if (
      lastAccess !== undefined &&
      !this.isStateMachinePinned(matchId) &&
      Date.now() - lastAccess > STATE_MACHINE_CACHE_TTL_MS
    ) {
      this.stateMachines.delete(matchId);
      this.stateMachineLastAccess.delete(matchId);
      return undefined;
    }
    this.stateMachines.delete(matchId);
    this.stateMachines.set(matchId, cached);
    this.stateMachineLastAccess.set(matchId, Date.now());
    return cached;
  }

  /**
   * Get bot user IDs participating in the match.
   */
  async getBotPlayerIds(matchId: string): Promise<Set<string>> {
    const cached = this.botPlayerIdsCache.get(matchId);
    if (cached) {
      const lastAccess = this.botPlayerIdsLastAccess.get(matchId);
      if (
        lastAccess !== undefined &&
        !this.isOwnedMatch(matchId) &&
        Date.now() - lastAccess > BOT_PLAYER_IDS_CACHE_TTL_MS
      ) {
        this.botPlayerIdsCache.delete(matchId);
        this.botPlayerIdsLastAccess.delete(matchId);
      } else {
        this.botPlayerIdsCache.delete(matchId);
        this.botPlayerIdsCache.set(matchId, cached);
        this.botPlayerIdsLastAccess.set(matchId, Date.now());
        return cached;
      }
    }

    const botPlayers = await this.prisma.matchPlayer.findMany({
      where: {
        matchId,
        user: {
          isBot: true,
        },
      },
      select: { userId: true },
    });
    const botSet = new Set(botPlayers.map((p) => p.userId));
    this.setCachedBotPlayerIds(matchId, botSet);
    return botSet;
  }

  /**
   * B4b snapshot-restore safety: drop the cached in-memory state machine so the
   * next `getStateMachine` reloads the canonical `match:state` from Redis. The
   * authoritative answer apply calls this after a fenced-persist RETRY (lease
   * lost / stale fence) so an unpersisted in-memory mutation can never be
   * observed by a later apply, resume, or presence sweep.
   */
  evictStateMachine(matchId: string): void {
    this.bootstrapPinnedMatches.delete(matchId);
    this.stateMachines.delete(matchId);
    this.stateMachineLastAccess.delete(matchId);
    this.botPlayerIdsCache.delete(matchId);
    this.botPlayerIdsLastAccess.delete(matchId);
    this.revisions.delete(matchId);
  }

  // Get state machine for match (restores from Redis if not in memory)
  async getStateMachine(
    matchId: string,
  ): Promise<MatchStateMachine | undefined> {
    const cached = this.getCachedStateMachine(matchId);
    if (cached) return cached;

    // Try restore from Redis: read canonical snapshot + uncommitted answer delta
    // atomically in one Lua call so a concurrent fencedStateSet + DEL answers
    // cannot slip between the two reads and drop acknowledged answers.
    // Propagate read errors so hydrateRecoveryState retries instead of caching
    // an incomplete state.
    const { json, rawAnswerHash } =
      typeof this.redis.getStateWithAnswers === "function"
        ? await this.redis.getStateWithAnswers(
            stateKey(matchId),
            answerHashKey(matchId),
          )
        : await Promise.all([
            this.redis.get(stateKey(matchId)),
            typeof this.redis.hgetall === "function"
              ? this.redis.hgetall(answerHashKey(matchId))
              : Promise.resolve({} as Record<string, string>),
          ]).then(([stateJson, answers]) => ({
            json: stateJson,
            rawAnswerHash: answers,
          }));
    if (!json) return undefined;

    let restored: MatchStateMachine;
    try {
      restored = MatchStateMachine.deserialize(json);
      this.logger.log(`Match state restored from Redis: ${matchId}`);
    } catch (error) {
      this.logger.error(
        `Failed to deserialize match state for ${matchId}`,
        error,
      );
      // Only the owning node may delete a corrupted snapshot, and it must do
      // so via fenced Lua CAS so a stale read can never wipe a live owner's
      // newer state or incremental answer hash.
      const ownerSnapshot = this.matchOwnership.getOwnershipSnapshot(matchId);
      if (ownerSnapshot) {
        await this.redis.fencedStateDelete(
          ownerKey(matchId),
          fenceKey(matchId),
          stateKey(matchId),
          revisionKey(matchId),
          {
            leaseValue: ownerSnapshot.leaseValue,
            expectedFence: ownerSnapshot.fence,
            answerHashKey: answerHashKey(matchId),
          },
        );
      }
      return undefined;
    }

    this.applyRecoveredIncrementalAnswers(matchId, restored, rawAnswerHash);

    // L3 fix: re-attach the correct answer from the DB. The
    // serialized state in Redis no longer contains correctAnswer
    // (it was a leak vector), so any in-flight round would fail
    // to grade without this lookup. The questionId is on the
    // restored state; we read the Question row to get the answer
    // key. The Question table has stricter access than the Redis
    // cache and is the natural single source of truth.
    await this.rehydrateCorrectAnswer(restored);

    this.setCachedStateMachine(matchId, restored);
    return restored;
  }

  // Look up the correct answer for the in-flight round's question
  // and attach it to the state machine. No-op if there is no
  // in-flight round or the round is already past ACTIVE.
  private async rehydrateCorrectAnswer(sm: MatchStateMachine): Promise<void> {
    const round = sm.getCurrentRound();
    if (!round) return;
    if (round.status !== "ACTIVE") return;
    const questionId = round.question?.id;
    if (!questionId) return;

    // This runs inside getStateMachine, which is on nearly every hot
    // path (submit answer, snapshot, disconnect, reconnect, every
    // timer callback). A throw here would propagate up and make a
    // recovered match with a missing/renamed Question PERMANENTLY
    // unrecoverable — every subsequent getStateMachine would throw.
    // So we log and degrade gracefully instead of throwing: the
    // round proceeds without an attached answer. evaluateRound will
    // then grade everyone as wrong for this round (no correctAnswer
    // to match), which is the same outcome as a round nobody got
    // right — the match still completes. Operators see an error-level
    // log to investigate the missing Question.
    try {
      const question = await this.prisma.question.findUnique({
        where: { id: questionId },
        select: { correctAnswer: true },
      });
      if (!question) {
        this.logger.error(
          `rehydrateCorrectAnswer: Question ${questionId} not found in DB; round ${round.roundNo} will be graded without a correct answer (all players eliminated this round). Match remains recoverable.`,
        );
        return;
      }
      sm.attachCorrectAnswer(question.correctAnswer);
      this.logger.log(
        `rehydrateCorrectAnswer: attached correct answer for question ${questionId} to round ${round.roundNo}`,
      );
    } catch (error) {
      // DB blip (connection error, timeout). Log and degrade rather
      // than throwing — see rationale above. The match stays
      // recoverable; a later getStateMachine call may succeed.
      this.logger.error(
        `rehydrateCorrectAnswer: DB lookup failed for question ${questionId}; round ${round.roundNo} will proceed without a re-attached answer. Match remains recoverable.`,
        error,
      );
    }
  }

  // Persist current state machine to Redis
  // H5 fix: 24-hour TTL (was 2h). The previous 2h TTL was too short
  // for long matches with extended pauses. The match state machine
  // is the only authoritative in-memory representation of an
  // in-flight match; losing it to a Redis expiry leaves a match
  // with a DB row but no runtime state. 24h is a generous upper
  // bound — no legitimate match should run that long. The state
  // machine is also deleted explicitly in finishMatch, so the TTL
  // is only the safety net for the crash-recovery case.
  async persistStateMachine(
    matchId: string,
    opts: { allowBlindBootstrap?: boolean } = {},
  ): Promise<PersistOutcome> {
    // Serialize persists for the SAME match so a concurrent pair cannot both
    // read the same expected revision and CAS with the same nextRevision — the
    // loser would RETRY and its canonical write would be silently dropped even
    // though this node is the legitimate owner. Each persist runs after the
    // previous one, observing its advanced revision.
    return this.runPersistExclusive(matchId, () =>
      this.persistStateMachineInner(matchId, opts),
    );
  }

  private async persistStateMachineInner(
    matchId: string,
    opts: { allowBlindBootstrap?: boolean },
  ): Promise<PersistOutcome> {
    const machine = this.stateMachines.get(matchId);
    if (!machine) return "BLIND";
    const blob = machine.serialize();

    // B2c: when this node owns the match, route the canonical write through the
    // fenced Lua CAS so a stale/resurrected owner (lease expired or fence
    // bumped by a takeover) cannot clobber match:state.
    const snapshot = this.matchOwnership.getOwnershipSnapshot(matchId);
    const isBlindBootstrap = !snapshot && Boolean(opts.allowBlindBootstrap);
    try {
      if (!snapshot) {
        // A node that does NOT own the match must not blind-write canonical
        // match:state — an unfenced write would clobber the owner's fenced CAS
        // writes and defeat the single-writer invariant. The only permitted blind
        // write is the explicit bootstrap at match creation, before any owner /
        // fence / revision exists. Every other no-snapshot path returns RETRY
        // (broadcast must be skipped) rather than clobber.
        if (opts.allowBlindBootstrap) {
          await this.redis.set(stateKey(matchId), blob, STATE_TTL_SEC);
          this.bootstrapPinnedMatches.delete(matchId);
          return "BLIND";
        }
        if (!this.bootstrapPinnedMatches.has(matchId)) {
          this.evictStateMachine(matchId);
        }
        this.logger.warn(
          `persistStateMachine: no ownership snapshot for ${matchId} and not a bootstrap write; refusing blind canonical write (RETRY, broadcast must be skipped)`,
        );
        return "RETRY";
      }

      // B2c fenced path. The cached revision is valid ONLY when it was written
      // under the SAME ownership fence we now hold. On a fence mismatch (takeover
      // / ownership handoff — the local cache is empty or belongs to a prior
      // epoch) reload the canonical revision from Redis; the persisted revision
      // may be well past INITIAL, and a stale/default 0 would make the fenced CAS
      // RETRY forever, stranding the restored owner.
      const cached = this.revisions.get(matchId);
      const expectedRevision =
        cached?.fence === snapshot.fence
          ? cached.revision
          : await this.readPersistedRevision(matchId);
      const nextRevision = expectedRevision + 1;
      const outcome = await this.redis.fencedStateSet(
        ownerKey(matchId),
        fenceKey(matchId),
        stateKey(matchId),
        revisionKey(matchId),
        {
          leaseValue: snapshot.leaseValue,
          expectedFence: snapshot.fence,
          blob,
          ttlSec: STATE_TTL_SEC,
          expectedRevision,
          nextRevision,
          answerHashKey: answerHashKey(matchId),
        },
      );
      if (outcome === "APPLIED") {
        // Bind the advanced revision to the fence it was written under and
        // release any bootstrap pin now that Redis holds a canonical copy.
        this.revisions.set(matchId, {
          fence: snapshot.fence,
          revision: nextRevision,
        });
        this.bootstrapPinnedMatches.delete(matchId);
      } else {
        if (!this.bootstrapPinnedMatches.has(matchId)) {
          this.evictStateMachine(matchId);
        }
        this.logger.warn(
          `persistStateMachine: fenced CAS RETRY for ${matchId} (lost ownership / stale fence); state NOT written, broadcast must be skipped`,
        );
      }
      return outcome;
    } catch (error) {
      // Evict the dirty cached state machine on fenced persist failure so a
      // subsequent persist on the same match cannot commit unconfirmed mutations.
      // Keep the in-memory instance on initial blind bootstrap failure because
      // createMatch swallows that error and no canonical Redis copy exists yet.
      if (!isBlindBootstrap) {
        this.evictStateMachine(matchId);
      }
      throw error;
    }
  }

  /**
   * Persist a single player answer incrementally to the companion hash
   * `match:answers:${matchId}` without re-serializing or rewriting the full
   * `match:state:${matchId}` blob. Serialized on the same per-match chain as
   * `persistStateMachine` so a subsequent phase-boundary snapshot strictly
   * follows and atomically clears the hash inside the same Lua CAS.
   */
  async persistIncrementalAnswer(
    matchId: string,
    roundNo: number,
    playerId: string,
    answer: AnswerState,
    secondChanceConsumed: boolean,
  ): Promise<PersistOutcome> {
    return this.runPersistExclusive(matchId, () =>
      this.persistIncrementalAnswerInner(
        matchId,
        roundNo,
        playerId,
        answer,
        secondChanceConsumed,
      ),
    );
  }

  private async persistIncrementalAnswerInner(
    matchId: string,
    roundNo: number,
    playerId: string,
    answer: AnswerState,
    secondChanceConsumed: boolean,
  ): Promise<PersistOutcome> {
    if (!this.stateMachines.has(matchId)) return "BLIND";
    const snapshot = this.matchOwnership.getOwnershipSnapshot(matchId);
    if (!snapshot) {
      this.evictStateMachine(matchId);
      this.logger.warn(
        `persistIncrementalAnswer: no ownership snapshot for ${matchId}; refusing blind write (RETRY)`,
      );
      return "RETRY";
    }
    try {
      const outcome = await this.redis.fencedAnswerHset(
        ownerKey(matchId),
        fenceKey(matchId),
        stateKey(matchId),
        answerHashKey(matchId),
        {
          leaseValue: snapshot.leaseValue,
          expectedFence: snapshot.fence,
          field: `${roundNo}:${playerId}`,
          value: JSON.stringify({ answer, secondChanceConsumed }),
          ttlSec: STATE_TTL_SEC,
        },
      );
      if (outcome !== "APPLIED") {
        this.evictStateMachine(matchId);
        this.logger.warn(
          `persistIncrementalAnswer: fenced HSET RETRY for ${matchId} (lost ownership / stale fence); broadcast must be skipped`,
        );
      }
      return outcome;
    } catch (error) {
      this.evictStateMachine(matchId);
      throw error;
    }
  }

  private applyRecoveredIncrementalAnswers(
    matchId: string,
    sm: MatchStateMachine,
    rawAnswerHash: Record<string, string> | null | undefined,
  ): void {
    if (!rawAnswerHash || typeof rawAnswerHash !== "object") return;
    const roundNo = sm.getCurrentRoundNo();
    for (const [field, rawValue] of Object.entries(rawAnswerHash)) {
      const sepIdx = field.indexOf(":");
      if (sepIdx <= 0) continue;
      const entryRoundNo = Number(field.slice(0, sepIdx));
      if (!Number.isInteger(entryRoundNo) || entryRoundNo !== roundNo) {
        continue;
      }
      const playerId = field.slice(sepIdx + 1);
      if (!playerId) continue;
      try {
        const parsed = JSON.parse(rawValue) as {
          answer?: AnswerState;
          secondChanceConsumed?: boolean;
        };
        if (parsed?.answer && typeof parsed.answer === "object") {
          sm.applyRecoveredRoundAnswer(
            entryRoundNo,
            playerId,
            parsed.answer,
            Boolean(parsed.secondChanceConsumed),
          );
        }
      } catch (error) {
        this.logger.warn(
          `getStateMachine: ignoring malformed incremental answer ${field} for ${matchId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // Run `fn` after any in-flight persist for the same match completes, so
  // fenced CAS operations on one match never overlap (see `persistChains`).
  // The stored chain tail never rejects (so a thrown persist can't orphan the
  // chain as an unhandled rejection); the returned promise still surfaces the
  // real outcome — including a throw — to the caller.
  private runPersistExclusive(
    matchId: string,
    fn: () => Promise<PersistOutcome>,
  ): Promise<PersistOutcome> {
    const prev = this.persistChains.get(matchId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.persistChains.set(
      matchId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  // Read the persisted match:state-revision from Redis for a match this node
  // has no local revision for (recovery / ownership handoff). Returns
  // INITIAL_STATE_REVISION when the key is absent, malformed, or unreadable so
  // the caller can still attempt a bootstrap/CAS rather than throw.
  private async readPersistedRevision(matchId: string): Promise<number> {
    try {
      const raw = await this.redis.get(revisionKey(matchId));
      if (raw !== null && raw !== undefined) {
        const parsed = Number(raw);
        if (Number.isInteger(parsed) && parsed >= 0) return parsed;
      }
    } catch (error) {
      this.logger.warn(
        `readPersistedRevision: failed to read revision for ${matchId}; defaulting to INITIAL: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return INITIAL_STATE_REVISION;
  }

  hasPendingGenerationInvalidation(matchId: string): boolean {
    return this.pendingGenerationInvalidations.has(matchId);
  }

  async invalidateMatchGeneration(matchId: string): Promise<void> {
    const epoch = ++this.nextInvalidationEpoch;
    this.invalidationEpochs.set(matchId, epoch);
    this.pendingGenerationInvalidations.add(matchId);
    const existingTimer = this.invalidationTimers.get(matchId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.invalidationTimers.delete(matchId);
    }

    await this.executeGenerationInvalidation(matchId, 1, epoch);
  }

  private isInvalidationStale(matchId: string, epoch: number): boolean {
    return this.isDestroyed || this.invalidationEpochs.get(matchId) !== epoch;
  }

  private clearInvalidationRecord(matchId: string, epoch: number): void {
    if (this.invalidationEpochs.get(matchId) === epoch) {
      this.invalidationEpochs.delete(matchId);
      this.pendingGenerationInvalidations.delete(matchId);
      const timer = this.invalidationTimers.get(matchId);
      if (timer) {
        clearTimeout(timer);
        this.invalidationTimers.delete(matchId);
      }
    }
  }

  private async purgeBestEffortCaches(matchId: string): Promise<void> {
    try {
      await this.redis.del(matchCacheKey(matchId));
    } catch {
      // best-effort
    }
    try {
      await this.redis.del(matchRoomCacheKey(matchId));
    } catch {
      // best-effort
    }
  }

  private scheduleInvalidationRetry(
    matchId: string,
    attempt: number,
    epoch: number,
  ): void {
    const delayMs = Math.min(100 * Math.pow(2, attempt - 1), 2000);
    const timer = setTimeout(() => {
      if (this.isInvalidationStale(matchId, epoch)) {
        return;
      }
      this.invalidationTimers.delete(matchId);
      void this.executeGenerationInvalidation(matchId, attempt + 1, epoch);
    }, delayMs);
    this.invalidationTimers.set(matchId, timer);
  }

  /** Bound a Redis EVALSHA (defineCommand) call with a local deadline so finishMatch cannot hang indefinitely. */
  private async incrMatchGenerationWithTimeout(
    key: string,
    ttlSec: string,
    timeoutMs: number,
  ): Promise<unknown> {
    const client =
      typeof this.redis.getClient === "function"
        ? this.redis.getClient()
        : null;
    const evalPromise = ensureIncrMatchGenerationCommand(client)
      ? client.incrMatchGeneration(key, ttlSec)
      : this.redis.eval(INCR_MATCH_GENERATION_SCRIPT, [key], [ttlSec]);
    // Suppress late unhandled rejections if the timeout rejects first.
    void evalPromise.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Generation invalidation redis.eval timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
    });

    try {
      return await Promise.race([evalPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async executeGenerationInvalidation(
    matchId: string,
    attempt: number,
    epoch: number,
  ): Promise<void> {
    if (this.isInvalidationStale(matchId, epoch)) {
      return;
    }

    try {
      await this.incrMatchGenerationWithTimeout(
        matchGenerationKey(matchId),
        String(MATCH_CACHE_TTL_SEC),
        GENERATION_INVALIDATION_TIMEOUT_MS,
      );
      if (this.isInvalidationStale(matchId, epoch)) {
        return;
      }
      if (attempt > 1) {
        await this.purgeBestEffortCaches(matchId);
      }
      this.clearInvalidationRecord(matchId, epoch);
    } catch (err) {
      if (this.isInvalidationStale(matchId, epoch)) {
        return;
      }
      if (attempt >= MAX_GENERATION_INVALIDATION_ATTEMPTS) {
        this.logger.error(
          `finishMatch: exceeded max retry attempts (${MAX_GENERATION_INVALIDATION_ATTEMPTS}) to increment match cache generation for ${matchId}`,
          err,
        );
        this.clearInvalidationRecord(matchId, epoch);
        return;
      }

      this.logger.warn(
        `finishMatch: failed to increment match cache generation for ${matchId} (attempt ${attempt}), scheduling retry`,
        err,
      );
      this.scheduleInvalidationRetry(matchId, attempt, epoch);
    }
  }

  onModuleDestroy() {
    this.isDestroyed = true;
    if (this.cacheSweepTimer) {
      clearInterval(this.cacheSweepTimer);
      this.cacheSweepTimer = null;
    }
    for (const timer of this.invalidationTimers.values()) {
      clearTimeout(timer);
    }
    this.invalidationTimers.clear();
    this.invalidationEpochs.clear();
    this.pendingGenerationInvalidations.clear();
    this.stateMachines.clear();
    this.stateMachineLastAccess.clear();
    this.bootstrapPinnedMatches.clear();
    this.botPlayerIdsCache.clear();
    this.botPlayerIdsLastAccess.clear();
    this.revisions.clear();
    this.persistChains.clear();
  }

  private parseCachedMatchPayload(
    cached: string,
    currentGen: string,
  ): MatchWithDetails | null {
    const parsed = JSON.parse(cached) as {
      gen?: string;
      data?: MatchWithDetails;
    };
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.gen !== undefined &&
      parsed.gen === currentGen &&
      parsed.data
    ) {
      const data = restoreMatchDates(parsed.data);
      if (data.status !== "FINISHED") {
        data.answers = [];
      }
      return data;
    }
    return null;
  }

  private async tryGetCachedMatch(
    matchId: string,
  ): Promise<{ data: MatchWithDetails | null; capturedGen: string | null }> {
    if (this.pendingGenerationInvalidations.has(matchId)) {
      return { data: null, capturedGen: null };
    }
    try {
      const [cached, gen] = await this.redis.mget(
        matchCacheKey(matchId),
        matchGenerationKey(matchId),
      );
      const currentGen = gen ?? "0";
      if (!cached) {
        return { data: null, capturedGen: currentGen };
      }
      const data = this.parseCachedMatchPayload(cached, currentGen);
      return { data, capturedGen: currentGen };
    } catch (err) {
      this.logger.warn(`Failed to read match cache for ${matchId}`, err);
      return { data: null, capturedGen: null };
    }
  }

  private async trySetCachedMatch(
    matchId: string,
    capturedGen: string,
    sanitized: MatchWithDetails,
  ): Promise<void> {
    if (this.pendingGenerationInvalidations.has(matchId)) {
      return;
    }
    try {
      const payload = JSON.stringify({
        gen: capturedGen,
        data: sanitized,
      });
      await this.redis.setIfGenMatches(
        matchGenerationKey(matchId),
        matchCacheKey(matchId),
        capturedGen,
        payload,
        MATCH_CACHE_TTL_SEC,
      );
    } catch (err) {
      this.logger.warn(`Failed to set match cache for ${matchId}`, err);
    }
  }

  // Get match by ID (with short-lived Redis cache to prevent DB connection spikes)
  async getMatch(
    matchId: string,
    options?: { bypassCacheIfNotFinished?: boolean },
  ): Promise<MatchWithDetails> {
    const { data: cachedMatch, capturedGen } =
      await this.tryGetCachedMatch(matchId);
    if (
      cachedMatch &&
      (!options?.bypassCacheIfNotFinished ||
        cachedMatch.status === MatchStatus.FINISHED)
    ) {
      return cachedMatch;
    }

    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: {
        players: {
          include: {
            user: { select: { id: true, username: true, avatar: true } },
          },
        },
        rounds: true,
        // Per-player answer correctness/timing is only safe after the match
        // finishes — live matches must not leak grading data publicly.
        answers: {
          select: {
            userId: true,
            isCorrect: true,
            responseTimeMs: true,
            roundId: true,
          },
        },
      },
    });

    if (!match) {
      throw new NotFoundException(ErrorCode.MATCH_NOT_FOUND);
    }

    const sanitized: MatchWithDetails =
      match.status === "FINISHED" ? match : { ...match, answers: [] };

    if (capturedGen !== null) {
      await this.trySetCachedMatch(matchId, capturedGen, sanitized);
    }

    return sanitized;
  }

  /**
   * Map a persisted match into the explicit match-results API contract,
   * computing deterministic 1-based placement/rank when the match is finished.
   */
  async getMatchResults(matchId: string): Promise<MatchResultDto> {
    const match = await this.getMatch(matchId, {
      bypassCacheIfNotFinished: true,
    });
    const rounds = (match.rounds ?? []).map((round) => ({
      id: round.id,
      roundNo: round.roundNo,
    }));
    const answers = (match.answers ?? []).map((answer) => ({
      userId: answer.userId,
      roundId: answer.roundId,
      isCorrect: answer.isCorrect,
      responseTimeMs: answer.responseTimeMs,
    }));
    const players = match.players ?? [];

    const placementByUserId = new Map<string, number>();
    if (match.status === MatchStatus.FINISHED && players.length > 0) {
      const orderedRounds = rounds
        .map((round, index) => ({
          id: round.id,
          roundNo: round.roundNo ?? index + 1,
        }))
        .sort((a, b) => a.roundNo - b.roundNo);
      const statsByUserId = new Map<
        string,
        {
          totalTimeMs: number;
          count: number;
          correctByRoundId: Map<string, boolean>;
        }
      >();

      for (const answer of answers) {
        const entry = statsByUserId.get(answer.userId) ?? {
          totalTimeMs: 0,
          count: 0,
          correctByRoundId: new Map<string, boolean>(),
        };
        if (answer.isCorrect) {
          entry.totalTimeMs += answer.responseTimeMs;
          entry.count += 1;
        }
        entry.correctByRoundId.set(answer.roundId, answer.isCorrect);
        statsByUserId.set(answer.userId, entry);
      }

      // Timeout eliminations do not persist a wrong Answer row, so infer
      // the elimination round from the first round where a non-winner lacked
      // a correct answer (matching ROUND_EVALUATED used for ELO).
      const findEliminatedRound = (
        correctByRoundId: Map<string, boolean> | undefined,
      ): number | null => {
        for (const round of orderedRounds) {
          if (correctByRoundId?.get(round.id) !== true) {
            return round.roundNo;
          }
        }
        return null;
      };

      const placed = assignPlacements(
        players.map((player) => {
          const stats = statsByUserId.get(player.userId);
          const isWinner = Boolean(
            match.winnerId && match.winnerId === player.userId,
          );
          const survivedRounds = isWinner
            ? rounds.length + 1
            : (findEliminatedRound(stats?.correctByRoundId) ?? rounds.length);
          return {
            userId: player.userId,
            score: player.score ?? 0,
            avgResponseMs:
              stats && stats.count > 0
                ? stats.totalTimeMs / stats.count
                : undefined,
            survivedRounds,
            isWinner,
          };
        }),
        match.winnerId,
      );
      for (const item of placed) {
        placementByUserId.set(item.userId, item.placement);
      }
    }

    const mappedPlayers: MatchResultPlayerDto[] = players.map((player) => {
      const placement = placementByUserId.get(player.userId) ?? null;
      return {
        userId: player.userId,
        score: player.score ?? 0,
        rank: placement,
        placement,
        eloBefore: player.eloBefore ?? null,
        eloAfter: player.eloAfter ?? null,
        eloDelta: player.eloDelta ?? null,
        user: player.user
          ? {
              id: player.user.id,
              username: player.user.username,
              avatar: player.user.avatar ?? null,
            }
          : null,
      };
    });

    if (placementByUserId.size > 0) {
      mappedPlayers.sort(
        (a, b) =>
          (a.placement ?? Number.MAX_SAFE_INTEGER) -
          (b.placement ?? Number.MAX_SAFE_INTEGER),
      );
    }

    return {
      winnerId: match.winnerId ?? null,
      status: match.status,
      rounds,
      answers,
      players: mappedPlayers,
    };
  }

  // Save match result
  //
  // H2 + M4 fix: the score persistence, the match status update, and
  // the room status update now run inside a SINGLE Prisma
  // transaction. Previously they were three separate awaits, so a
  // partial failure (DB blip between the second and third await)
  // could leave the database in an inconsistent state where the
  // match was FINISHED in the Match table but the Room was still
  // IN_GAME (or vice versa). Players would see a finished match
  // but the room would still be playable.
  //
  // The cleanup order is also fixed: Redis delete runs BEFORE the
  // in-memory stateMachines.delete. The old order meant a Redis
  // failure left a zombie state in Redis pointing at a deleted
  // in-memory entry; getStateMachine would then restore a stale
  // state on the next call. The new order ensures Redis is clean
  // before the in-memory map is, so a late getStateMachine call
  // (after finishMatch) returns undefined and the handler short-
  // circuits cleanly.
  //
  // The `roomId` argument replaces an inline DB lookup. The caller
  // (GameLoopService or AdminService) has it on hand: the game loop
  // gets it from the state machine, the admin path gets it via a
  // one-shot match query. This keeps the transaction list short
  // and avoids a `findUnique` inside `$transaction` (which is
  // awkward in Prisma's typed transaction API).
  async cleanupMatchRedisState(
    matchId: string,
    opts: { preserveIfOwned?: boolean } = {},
  ): Promise<void> {
    let shouldClearReadCaches = true;
    try {
      const snapshot = this.matchOwnership.getOwnershipSnapshot(matchId);
      if (snapshot) {
        // Owner-path cleanup: fence the delete so a superseded owner's late
        // finish cannot remove canonical state a NEW owner has since written.
        // A no-op (false) means ownership already moved on — leave it intact.
        const deleted = await this.redis.fencedStateDelete(
          ownerKey(matchId),
          fenceKey(matchId),
          stateKey(matchId),
          revisionKey(matchId),
          {
            leaseValue: snapshot.leaseValue,
            expectedFence: snapshot.fence,
            answerHashKey: answerHashKey(matchId),
          },
        );
        if (!deleted) {
          shouldClearReadCaches = false;
          this.logger.warn(
            `finishMatch: fenced state cleanup for ${matchId} was a no-op (ownership moved on); leaving canonical state for the current owner`,
          );
        }
      } else if (opts.preserveIfOwned) {
        // Launch-rollback cleanup without a local ownership snapshot: delete
        // bootstrap state/revision only if no other node currently holds the
        // owner lease.
        const deleted = await this.redis.eval(
          DELETE_MATCH_STATE_IF_UNOWNED_SCRIPT,
          [
            ownerKey(matchId),
            stateKey(matchId),
            revisionKey(matchId),
            answerHashKey(matchId),
          ],
          [],
        );
        if (deleted !== 1) {
          shouldClearReadCaches = false;
          this.logger.warn(
            `cleanupMatchRedisState: skipped Redis state cleanup for ${matchId} because an owner lease exists`,
          );
        }
      } else {
        // No ownership snapshot (admin force-termination / legacy path): delete
        // unconditionally so a terminated match never strands Redis state.
        await this.redis.del(stateKey(matchId));
        // B2c: drop the fenced-CAS revision key alongside the state.
        await this.redis.del(revisionKey(matchId));
        await this.redis.del(answerHashKey(matchId));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to delete Redis state for match ${matchId} (will be cleaned on next Redis flush): ${message}`,
      );
    }

    if (!shouldClearReadCaches) {
      return;
    }

    try {
      // Invalidate short-lived read caches independently of state cleanup
      await this.redis.del(matchCacheKey(matchId));
      await this.redis.del(matchRoomCacheKey(matchId));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to delete Redis read caches for match ${matchId}: ${message}`,
      );
    }
  }

  async finishMatch(
    matchId: string,
    winnerId: string | null,
    roomId: string,
    isAdminTermination = false,
    returnNullOnClaimMiss = false,
    onClaimCommitted?: (match: {
      id: string;
      winnerId: string | null;
      endedAt: Date | null;
    }) => void,
  ) {
    let stateMachine: MatchStateMachine | null = null;
    let playerScores: ReturnType<MatchStateMachine["getPlayerScores"]> = [];
    if (!isAdminTermination) {
      stateMachine = this.stateMachines.get(matchId) ?? null;
      stateMachine ??= (await this.getStateMachine(matchId)) ?? null;
      if (stateMachine) {
        playerScores = stateMachine.getPlayerScores();
      }
    }

    // H2 + 2d: Single interactive Prisma transaction for the entire match finish workflow.
    // The conditional match claim, ELO reads in buildScoreUpdateOps, and all score/ELO/room
    // updates execute within this single transaction. If any read or write fails, the entire
    // transaction rolls back atomically without leaving the match in a partial FINISHED state.
    const txResult = await this.prisma.$transaction(async (tx) => {
      // 1. Conditional match claim: atomic check-and-set.
      // If the match was already FINISHED by a concurrent caller, count === 0.
      const claimResult = await tx.match.updateMany({
        where: { id: matchId, status: { not: MatchStatus.FINISHED } },
        data: {
          status: MatchStatus.FINISHED,
          winnerId,
          endedAt: new Date(),
        },
      });
      if (claimResult.count === 0) {
        this.logger.warn(
          `finishMatch: match ${matchId} was already FINISHED; treating this call as a no-op (claim gate). winnerId/endedAt left untouched.`,
        );
        const existingMatch = await tx.match.findUnique({
          where: { id: matchId },
        });
        return { match: existingMatch, claimed: false };
      }

      // 2. Claim succeeded — execute score / ELO updates within the interactive transaction.
      if (!isAdminTermination) {
        await this.buildScoreUpdateOps(matchId, stateMachine, playerScores, tx);
      }

      // 3. Update room status to FINISHED
      const updatedRoom = await tx.room.update({
        where: { id: roomId },
        data: { status: RoomStatus.FINISHED },
        select: { code: true },
      });

      // 4. Fetch the canonical match row before committing
      const match = await tx.match.findUnique({
        where: { id: matchId },
      });

      return { match, claimed: true, roomCode: updatedRoom?.code };
    });

    const { match, claimed, roomCode } = txResult;
    if (!claimed) {
      return returnNullOnClaimMiss ? null : match;
    }

    // Fire post-commit notification before Redis/cache cleanup so callers
    // broadcasting MATCH_FINISHED do not race behind non-owner DB polling.
    if (match && onClaimCommitted) {
      try {
        onClaimCommitted(match);
      } catch (err) {
        this.logger.warn(
          `finishMatch: onClaimCommitted callback failed for match ${matchId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Increment cache generation immediately after the DB transaction
    // completes, before and independently of Redis state cleanup,
    // so cleanup failures cannot leave the generation unchanged.
    // Note: pendingGenerationInvalidations is an in-memory set local to this
    // node only; other nodes may continue serving cached match data within the
    // 5-second TTL window until their local cache expires or generation is bumped.
    // If redis.incr fails, this node persistently retries with backoff.
    await this.invalidateMatchGeneration(matchId);

    // M4 fix: Redis cleanup BEFORE in-memory cleanup. If Redis throws,
    // the in-memory state is still present, so getStateMachine will
    // keep returning the (now-fully-FINISHED) machine and the API
    // stays consistent. Operators see a logged warning; the state
    // is functionally clean for new requests.
    await this.cleanupMatchRedisState(matchId);
    await releaseRoomBotReservationsBestEffort(this.redis, roomId, this.logger);

    // Invalidate room details + public rooms caches after commit (bounded so a
    // hung Redis eval cannot stall finishMatch cleanup). Best-effort: never
    // throw after the DB transaction committed, or callers/retries would skip
    // emitting MATCH_FINISHED on claim miss.
    let roomCacheTimeout: NodeJS.Timeout | undefined;
    try {
      const invalidation = Promise.all([
        this.roomCache.invalidateRoomDetails(roomId, roomCode),
        this.roomCache.invalidatePublicRooms(),
      ]);
      invalidation.catch(() => {
        // Logged by the catch block below if it settles before the timeout;
        // prevents unhandledRejection when the timeout wins the race.
      });
      await Promise.race([
        invalidation,
        new Promise<void>((resolve) => {
          roomCacheTimeout = setTimeout(
            resolve,
            GENERATION_INVALIDATION_TIMEOUT_MS,
          );
          roomCacheTimeout.unref?.();
        }),
      ]);
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate room cache after finishMatch for room ${roomId} (match ${matchId})`,
        error,
      );
    } finally {
      if (roomCacheTimeout) {
        clearTimeout(roomCacheTimeout);
      }
    }

    // Only after Redis is clean do we drop the in-memory entry.
    this.bootstrapPinnedMatches.delete(matchId);
    this.stateMachines.delete(matchId);
    this.stateMachineLastAccess.delete(matchId);
    this.botPlayerIdsCache.delete(matchId);
    this.botPlayerIdsLastAccess.delete(matchId);
    this.revisions.delete(matchId);
    this.persistChains.delete(matchId);

    const winnerDetails = winnerId
      ? `, winner: ${winnerId}`
      : " (admin termination, no winner)";
    this.logger.log(`Match finished: ${matchId}${winnerDetails}`);
    return match;
  }

  private extractEventLogSummaries(stateMachine: MatchStateMachine): {
    cardsPlayedByUser: Map<string, number>;
    classByUser: Map<string, string>;
    eliminatedRoundByUser: Map<string, number>;
  } {
    const cardsPlayedByUser = new Map<string, number>();
    const classByUser = new Map<string, string>();
    const eliminatedRoundByUser = new Map<string, number>();

    for (const entry of stateMachine.getEventLog()) {
      switch (entry.type) {
        case MatchEventType.CARD_RESOLVED:
          this.recordCardResolved(
            entry.payload as CardEffectEvent,
            cardsPlayedByUser,
          );
          break;
        case MatchEventType.CLASS_ASSIGNED:
          this.recordClassAssigned(
            entry.payload as ClassAssignedEvent,
            classByUser,
          );
          break;
        case "ROUND_EVALUATED":
          this.recordRoundEvaluated(
            entry.payload as {
              roundNo?: number;
              eliminatedIds?: string[];
            },
            eliminatedRoundByUser,
          );
          break;
      }
    }

    return { cardsPlayedByUser, classByUser, eliminatedRoundByUser };
  }

  private recordCardResolved(
    payload: CardEffectEvent | undefined,
    cardsPlayedByUser: Map<string, number>,
  ): void {
    const playerId = payload?.playedByPlayerId;
    if (playerId) {
      cardsPlayedByUser.set(
        playerId,
        (cardsPlayedByUser.get(playerId) ?? 0) + 1,
      );
    }
  }

  private recordClassAssigned(
    payload: ClassAssignedEvent | undefined,
    classByUser: Map<string, string>,
  ): void {
    const assignments = payload?.assignments ?? [];
    for (const a of assignments) {
      classByUser.set(a.playerId, a.classId);
    }
  }

  private recordRoundEvaluated(
    payload:
      | {
          roundNo?: number;
          eliminatedIds?: string[];
        }
      | undefined,
    eliminatedRoundByUser: Map<string, number>,
  ): void {
    if (
      typeof payload?.roundNo !== "number" ||
      !Array.isArray(payload.eliminatedIds)
    ) {
      return;
    }

    for (const playerId of payload.eliminatedIds) {
      eliminatedRoundByUser.set(playerId, payload.roundNo);
    }
  }

  private async applyUserEloIncrements(
    eloResults: Array<{ userId: string; delta: number }>,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (eloResults.length === 0) return;

    const deltaByUser = new Map<string, number>();
    for (const r of eloResults) {
      if (r.delta === 0) continue;
      deltaByUser.set(r.userId, (deltaByUser.get(r.userId) ?? 0) + r.delta);
    }
    if (deltaByUser.size === 0) return;

    const valueRows = Array.from(deltaByUser.entries()).map(
      ([userId, delta]) => Prisma.sql`(${userId}::text, ${delta}::int)`,
    );

    await tx.$executeRaw(Prisma.sql`
      UPDATE "users" AS u
      SET "elo" = u."elo" + v."delta", "updatedAt" = NOW()
      FROM (VALUES ${Prisma.join(valueRows)}) AS v("id", "delta")
      WHERE u."id" = v."id"
    `);
  }

  // Build and execute the score-update Prisma operations inside the transaction.
  // Throws if the state machine is missing or has no player scores to prevent committing FINISHED status with lost scores.
  private async buildScoreUpdateOps(
    matchId: string,
    stateMachine: MatchStateMachine | null,
    playerScores: ReturnType<MatchStateMachine["getPlayerScores"]>,
    tx: Prisma.TransactionClient,
  ) {
    if (!stateMachine) {
      this.logger.error(
        `buildScoreUpdateOps: no state machine found for match ${matchId} in memory or Redis on a normal finish; aborting finish transaction.`,
      );
      throw new Error(
        `Failed to finalize match ${matchId}: state machine not found in memory or Redis`,
      );
    }
    if (playerScores.length === 0) {
      this.logger.error(
        `buildScoreUpdateOps: state machine for match ${matchId} has no player scores on a normal finish; aborting finish transaction.`,
      );
      throw new Error(
        `Failed to finalize match ${matchId}: state machine has empty player scores`,
      );
    }

    const { cardsPlayedByUser, classByUser, eliminatedRoundByUser } =
      this.extractEventLogSummaries(stateMachine);

    // Phase 4 — ELO Rating calculation (Multiplayer Battle Royale ELO).
    // Fetch starting ELO for all participating users, assign placements
    // based on scores, calculate new ELO ratings, and persist both
    // MatchPlayer history and User.elo.
    const userIds = Array.from(new Set(playerScores.map((p) => p.userId)));
    const userRows = await tx.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, elo: true },
    });
    const eloByUser = new Map<string, number>(
      userRows.map((u) => [u.id, u.elo]),
    );

    const winnerId = stateMachine.getState().winnerId;
    const totalRounds =
      stateMachine.getState().totalRounds ??
      stateMachine.getState().currentRoundNo;

    const placedPlayers = assignPlacements(
      playerScores.map((p) => ({
        userId: p.userId,
        score: p.score,
        avgResponseMs: p.avgResponseMs,
        survivedRounds:
          p.userId === winnerId
            ? totalRounds
            : (eliminatedRoundByUser.get(p.userId) ?? totalRounds),
        isWinner: p.userId === winnerId,
      })),
      winnerId,
    );

    const eloInputs: EloPlayerInput[] = placedPlayers.map((p) => ({
      userId: p.userId,
      currentElo: eloByUser.get(p.userId) ?? DEFAULT_ELO,
      placement: p.placement,
      score: p.score,
    }));

    const eloResults = calculateMultiplayerElo(eloInputs);
    const eloResultByUser = new Map(eloResults.map((r) => [r.userId, r]));

    const matchPlayerValueRows = playerScores.map((p) => {
      const eloRes = eloResultByUser.get(p.userId);
      return Prisma.sql`(${matchId}::text, ${p.userId}::text, ${p.score}::int, ${cardsPlayedByUser.get(p.userId) ?? 0}::int, ${classByUser.get(p.userId) ?? null}::text, ${eloRes?.currentElo ?? null}::int, ${eloRes?.newElo ?? null}::int, ${eloRes?.delta ?? null}::int)`;
    });

    await tx.$executeRaw(Prisma.sql`
      UPDATE "match_players" AS mp
      SET
        "score" = v."score",
        "cardsPlayed" = v."cardsPlayed",
        "classId" = v."classId",
        "eloBefore" = v."eloBefore",
        "eloAfter" = v."eloAfter",
        "eloDelta" = v."eloDelta"
      FROM (VALUES ${Prisma.join(matchPlayerValueRows)}) AS v("matchId", "userId", "score", "cardsPlayed", "classId", "eloBefore", "eloAfter", "eloDelta")
      WHERE mp."matchId" = v."matchId" AND mp."userId" = v."userId"
    `);

    await this.applyUserEloIncrements(eloResults, tx);
  }

  // Save round result
  async saveRound(matchId: string, roundNo: number, questionId: string) {
    return await this.prisma.matchRound.create({
      data: {
        matchId,
        roundNo,
        questionId,
      },
    });
  }

  // Save the round row and its batched answers in a single Prisma
  // $transaction. Used by GameLoopService.endRound so a partial
  // failure (e.g. saveAnswers throws after saveRound commits) can
  // never leave the database in a state where the round row exists
  // without its answers — which would (a) silently lose answer
  // history for the round and (b) trip @@unique([matchId, roundNo])
  // on the next retry after a process restart (Redis still holds
  // the pre-transition state, the timer re-fires endRound, and
  // P2002 on the second create would permanently stall the match).
  //
  // Returns the created round row so the caller can correlate the
  // result with subsequent answer writes (the roundId is also
  // stamped onto every Answer row inside the transaction).
  async saveRoundAndAnswers(
    matchId: string,
    roundNo: number,
    questionId: string,
    answers: Array<{
      userId: string;
      answer: string;
      isCorrect: boolean;
      responseTimeMs: number;
    }>,
  ) {
    // 2b fix: idempotency against a post-commit retry. The single
    // $transaction makes round + answers atomic, but atomic is not
    // idempotent: if endRound runs twice with the round already
    // committed the first time (e.g. process restart with Redis still
    // holding ROUND_ACTIVE, timer re-fires), the second
    // matchRound.create hits @@unique([matchId, roundNo]) with a
    // P2002 — which would propagate up and permanently stall the
    // match. We pre-check for an existing round inside the
    // transaction and short-circuit to a no-op if it's already there,
    // and we also catch P2002 defensively in case two callers race
    // past the pre-check concurrently.
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.matchRound.findUnique({
          where: { matchId_roundNo: { matchId, roundNo } },
        });
        if (existing) {
          this.logger.warn(
            `saveRoundAndAnswers: round ${roundNo} for match ${matchId} already persisted; treating as no-op (idempotent retry).`,
          );
          return existing;
        }

        const round = await tx.matchRound.create({
          data: { matchId, roundNo, questionId },
        });
        if (answers.length > 0) {
          await tx.answer.createMany({
            data: answers.map((a) => ({
              matchId,
              roundId: round.id,
              userId: a.userId,
              answer: a.answer,
              isCorrect: a.isCorrect,
              responseTimeMs: a.responseTimeMs,
            })),
          });
        }
        return round;
      });
    } catch (error) {
      // P2002 = unique constraint violation. A concurrent caller
      // committed the same round between our pre-check and create.
      // Treat as already-saved (idempotent) rather than stalling the
      // match.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        this.logger.warn(
          `saveRoundAndAnswers: P2002 on round ${roundNo} for match ${matchId} (concurrent retry won the race); treating as already-saved.`,
        );
        const existing = await this.prisma.matchRound.findUnique({
          where: { matchId_roundNo: { matchId, roundNo } },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  // Save answer
  async saveAnswer(
    matchId: string,
    roundId: string,
    userId: string,
    answer: string,
    isCorrect: boolean,
    responseTimeMs: number,
  ) {
    return await this.prisma.answer.create({
      data: {
        matchId,
        roundId,
        userId,
        answer,
        isCorrect,
        responseTimeMs,
      },
    });
  }

  // Save multiple answers in a single batch
  async saveAnswers(
    answers: Array<{
      matchId: string;
      roundId: string;
      userId: string;
      answer: string;
      isCorrect: boolean;
      responseTimeMs: number;
    }>,
  ) {
    if (answers.length === 0) return { count: 0 };
    return await this.prisma.answer.createMany({
      data: answers,
    });
  }
}

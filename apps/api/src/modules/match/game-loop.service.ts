import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Server } from "socket.io";
import {
  GAME_CONFIG,
  MatchStatus,
  RoomStatus,
  RoomError,
  ErrorCode,
  ServerEvent,
} from "@arena/shared";
import { MatchService, stateKey } from "./match.service";
import { QuestionService } from "../question/question.service";
import { RoomService } from "../room/room.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { RoomCacheStore } from "../room/room-cache.store";
import { MatchRoundRunner } from "./match-round-runner";
import { LobbyCountdownService } from "./lobby-countdown.service";
import { MatchOwnershipService } from "./match-ownership.service";
import {
  MatchCommandService,
  makeCommandEnvelope,
} from "./match-command.service";
import {
  ROOM_STOP_RUNTIME_CHANNEL,
  type RoomStopRuntimePayload,
} from "./game-loop.types";
import {
  emitMatchStarting,
  emitRoomStatusUpdated,
  emitRoomTerminated,
  emitWaitingRoomState,
  resolveFinishedMatchOutcome,
} from "./game-loop.helpers";
import { emitAnswerResult } from "./game-loop.events";

// Re-export for backwards compatibility with existing spec imports.

/**
 * Authoritative finish result for `forceFinishMatchForDisband`. Returned to
 * the caller (e.g. `PresenceService.sweep`) so it can broadcast
 * `ServerEvent.MATCH_FINISHED` with the canonical `winnerId` / `totalRounds`
 * / `finishedAt` from the state machine + `matchService.finishMatch` DB row
 * — never synthetic zeros.
 *
 * `null` means "this call did not produce a result to emit": either the
 * match was already finishing (the in-flight natural finish owns the
 * emission) or the finish was a no-op (idempotent guard hit). The caller
 * MUST skip its own `MATCH_FINISHED` emission in that case so we get
 * exactly one event per match end.
 */
export type FinishResult = {
  matchId: string;
  winnerId: string | null;
  totalRounds: number;
  finishedAt: Date;
};

/**
 * Thrown by `forceFinishMatchForDisband` when `persistStateMachine` returns
 * `RETRY` (ownership/fence moved on or CAS contended). Signals callers like
 * `PresenceService.sweep` to defer room/membership teardown until recovery
 * settles rather than treating the outcome as a completed finish.
 */
export class MatchDisbandDeferredError extends Error {
  constructor(matchId: string, reason = "persistStateMachine returned RETRY") {
    super(
      `forceFinishMatchForDisband deferred for match ${matchId}: ${reason}`,
    );
    this.name = "MatchDisbandDeferredError";
  }
}

const DISBAND_FINISH_WAIT_TIMEOUT_MS = 2_000;
const DISBAND_FINISH_POLL_INTERVAL_MS = 50;

const ROOM_STOP_SUBSCRIBE_RETRY_MS = 5_000;
const ROOM_STOP_RECONCILE_INTERVAL_MS = 60_000;

@Injectable()
export class GameLoopService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GameLoopService.name);
  // The timer-driven match loop (countdown → round → finish + in-match
  // player events). GameLoopService owns it and drives it from
  // launchRoomMatch / stopRoomRuntime; the socket handlers reach its
  // in-match events through this class's thin facade below.
  private readonly roundRunner: MatchRoundRunner;
  private server?: Server;
  private isDestroyed = false;
  private hasCompletedInitialSubscribe = false;
  private stopSubscribeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposeSubscriberReadyListener: (() => void) | null = null;
  private readonly onRoomStopMessage = (raw: string): Promise<void> =>
    this.handleRoomStopMessage(raw);
  private readonly roomCache: RoomCacheStore;

  constructor(
    private readonly matchService: MatchService,
    questionService: QuestionService,
    private readonly roomService: RoomService,
    // B3 fix: we need direct Prisma access inside `launchRoomMatch`
    // to acquire a row-level lock on the Room row + perform the
    // status / currentMatchId check atomically. The same pattern
    // is used in `RoomService.joinRoom` (see
    // `apps/api/src/modules/room/room.service.ts:171-182`). The
    // PrismaModule is global, so no module change is required.
    private readonly prisma: PrismaService,
    // Pre-match lobby countdown + boot recovery. GameLoopService is the
    // only caller that drives it (launch/stop); the reverse edge is the
    // launcher callback wired below, so the DI is one-directional.
    private readonly lobbyCountdown: LobbyCountdownService,
    // B2b: owner-lease acquisition at launch + release on stop/finish.
    private readonly matchOwnership: MatchOwnershipService,
    // B4a/B4b: owner command channel — forwarded-answer consumer + fenced apply.
    private readonly matchCommand: MatchCommandService,
    // Cross-node admin room-termination stop signal subscriber.
    private readonly redis: RedisService,
  ) {
    this.roomCache = new RoomCacheStore(redis);
    this.roundRunner = new MatchRoundRunner(
      matchService,
      questionService,
      roomService,
      matchOwnership,
      async (matchId) => {
        this.matchCommand.deregisterMatch(matchId);
        await this.matchCommand.disposeStream(matchId);
      },
      (matchId) => {
        this.matchCommand.deregisterMatch(matchId);
      },
    );
    // B4b: wire the fenced side effects the authoritative answer apply runs
    // after a successful persist (canonical ANSWER_RESULT + early termination).
    this.matchCommand.setSideEffects({
      publishAnswerResult: (env, roomId, result, roundNo, server) =>
        emitAnswerResult(
          server,
          roomId,
          env.matchId,
          env.body.userId,
          result,
          roundNo,
        ),
      checkEarlyTermination: (matchId, roomId, server) =>
        this.roundRunner.checkEarlyTermination(matchId, roomId, server),
      // B5: player_disconnect forwarded from a non-owner presence leader. The
      // owner is the single writer; roomId is resolved from authoritative state
      // inside handlePlayerDisconnect, never from the command payload.
      //
      // Symmetric with submit_answer (applyAnswerAuthoritative): a non-APPLIED
      // outcome from the runner means the fenced persist did NOT land on the
      // canonical writer (lease lost / BLIND), so we MUST return "RETRY" to
      // leave the stream entry pending. Without this, the entry would be XACKed
      // and the disconnect silently dropped. eventId dedup in
      // applyDisconnectAuthoritative covers redelivery after a successful apply.
      handlePlayerDisconnect: async (env, _owner, server) => {
        if (env.body.type !== "player_disconnect") return "APPLIED";
        try {
          const outcome = await this.roundRunner.handlePlayerDisconnect(
            env.matchId,
            env.body.userId,
            server,
          );
          if (outcome === "APPLIED" || outcome === "NOOP") return "APPLIED";
          this.logger.warn(
            `handlePlayerDisconnect non-canonical outcome ${outcome} for ${env.matchId}/${env.body.userId} (RETRY, entry stays pending)`,
          );
          return "RETRY";
        } catch (err) {
          this.logger.warn(
            `handlePlayerDisconnect apply failed for ${env.matchId}/${env.body.userId} (RETRY): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return "RETRY";
        }
      },
      // Terminal finish forwarded from a non-owner presence leader during
      // host-stale disband. Resolves roomId from authoritative state/DB,
      // executes the fenced owner finish path, and emits MATCH_FINISHED only
      // when this node won the DB claim gate (finishResult !== null).
      handleForceFinishMatch: async (env, _owner, server) => {
        if (env.body.type !== "force_finish_match") {
          return "DUPLICATE_SUBMISSION";
        }
        const { expectedHostId, expiresAt } = env.body;
        try {
          if (Date.now() > expiresAt) {
            this.logger.log(
              `handleForceFinishMatch: command ${env.eventId} for match ${env.matchId} expired (expiresAt=${expiresAt}); acking as no-op`,
            );
            return "DUPLICATE_SUBMISSION";
          }
          const roomId = await this.matchService.getRoomIdByMatchId(
            env.matchId,
          );
          if (!roomId) {
            this.logger.warn(
              `handleForceFinishMatch: roomId not found for match ${env.matchId}; acking as terminal no-op`,
            );
            return "DUPLICATE_SUBMISSION";
          }
          let currentRoom: Awaited<ReturnType<RoomService["getRoom"]>>;
          try {
            currentRoom = await this.roomService.getRoom(roomId, {
              skipCache: true,
            });
          } catch (roomErr) {
            if (
              roomErr instanceof RoomError &&
              roomErr.code === ErrorCode.ROOM_NOT_FOUND
            ) {
              this.logger.warn(
                `handleForceFinishMatch: room ${roomId} not found for match ${env.matchId}; acking as terminal no-op`,
              );
              return "DUPLICATE_SUBMISSION";
            }
            throw roomErr;
          }
          if (currentRoom.hostId !== expectedHostId) {
            this.logger.log(
              `handleForceFinishMatch: host changed for room ${roomId} (expected=${expectedHostId}, actual=${currentRoom.hostId}); acking as no-op`,
            );
            return "DUPLICATE_SUBMISSION";
          }
          let presence: Map<string, boolean>;
          try {
            presence = await this.roomService.checkPresenceBatch(roomId, [
              expectedHostId,
            ]);
          } catch (presenceErr) {
            this.logger.warn(
              `handleForceFinishMatch: presence check failed for match ${env.matchId} / host ${expectedHostId} (RETRY): ${
                presenceErr instanceof Error
                  ? presenceErr.message
                  : String(presenceErr)
              }`,
            );
            return "RETRY";
          }
          if (presence.get(expectedHostId) === true) {
            this.logger.log(
              `handleForceFinishMatch: host ${expectedHostId} is online in room ${roomId} for match ${env.matchId}; acking as no-op`,
            );
            return "DUPLICATE_SUBMISSION";
          }
          if (Date.now() > expiresAt) {
            this.logger.log(
              `handleForceFinishMatch: command ${env.eventId} for match ${env.matchId} expired after host/presence check; acking as no-op`,
            );
            return "DUPLICATE_SUBMISSION";
          }
          const currentOwner = this.matchOwnership.currentFence(env.matchId);
          if (
            !this.roundRunner.isMatchFinishing(env.matchId) &&
            currentOwner == null
          ) {
            this.logger.warn(
              `handleForceFinishMatch: lost ownership while resolving roomId for ${env.matchId} (RETRY)`,
            );
            return "RETRY";
          }
          const finishResult = await this.executeForceFinishOnOwner(
            env.matchId,
            roomId,
            (committed) => {
              // Emit MATCH_FINISHED immediately after DB commit and BEFORE
              // disposeStream/release so a non-owner polling DB FINISHED
              // cannot race ahead with disbandRoom events before this emit.
              try {
                server.to(`room:${roomId}`).emit(ServerEvent.MATCH_FINISHED, {
                  matchId: committed.matchId,
                  winnerId: committed.winnerId,
                  totalRounds: committed.totalRounds,
                  finishedAt: committed.finishedAt.getTime(),
                });
              } catch (emitErr) {
                this.logger.warn(
                  `handleForceFinishMatch: MATCH_FINISHED emit failed for ${env.matchId} after DB commit: ${
                    emitErr instanceof Error ? emitErr.message : String(emitErr)
                  }`,
                );
              }
            },
            currentOwner ?? undefined,
          );
          if (
            finishResult === null &&
            !(await this.isMatchAlreadyFinishedInDb(env.matchId))
          ) {
            this.logger.warn(
              `handleForceFinishMatch: match ${env.matchId} is not FINISHED in DB after executeForceFinishOnOwner returned null (e.g. natural finish aborted without committing); returning RETRY`,
            );
            return "RETRY";
          }
          return "APPLIED";
        } catch (err) {
          this.logger.warn(
            `handleForceFinishMatch failed for ${env.matchId} (RETRY): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return "RETRY";
        }
      },
    });
    // B2c: let the ownership heartbeat cancel a match's timers when this node
    // loses the lease (relinquish path). One-directional: the runner is not DI.
    this.matchOwnership.setRoundRunner(this.roundRunner);
    // B3b: wire the recovery collaborators so boot/orphan takeover can hydrate
    // canonical state and resume the loop. MatchService already depends on
    // MatchOwnershipService, so this setter (not DI) avoids the cycle.
    this.matchOwnership.setRecoveryDeps({
      getStateMachine: (matchId) => matchService.getStateMachine(matchId),
      getRoomIdByMatchId: (matchId) => matchService.getRoomIdByMatchId(matchId),
      isMatchFinishedInDb: (matchId) =>
        this.isMatchAlreadyFinishedInDb(matchId),
      resumeMatchLoop: async (matchId, hydratedSm, roomId, server) => {
        // B4b: register the owner command consumer on takeover so forwarded
        // answers (incl. any XAUTOCLAIM'd during the failover gap) are drained.
        await this.matchCommand.registerMatch(matchId, server);
        await this.roundRunner.resumeMatchLoop(
          matchId,
          hydratedSm,
          roomId,
          server,
        );
      },
    });
    // When a lobby countdown expires (live or recovered), launch the
    // match through the same auto-start path the timer used to call.
    this.lobbyCountdown.setLauncher((roomId, server) =>
      this.launchRoomMatch(roomId, server, { isAutoStart: true }),
    );
  }

  onModuleInit(): void {
    this.isDestroyed = false;
    this.hasCompletedInitialSubscribe = false;
    this.disposeSubscriberReadyListener?.();
    this.disposeSubscriberReadyListener =
      typeof this.redis.onSubscriberReady === "function"
        ? this.redis.onSubscriberReady(() => {
            if (this.hasCompletedInitialSubscribe && !this.isDestroyed) {
              void this.runReconcileWithRetry();
            }
          })
        : null;
    void this.subscribeToRoomStopChannel();
  }

  async onModuleDestroy(): Promise<void> {
    this.isDestroyed = true;
    this.disposeSubscriberReadyListener?.();
    this.disposeSubscriberReadyListener = null;
    if (this.stopSubscribeRetryTimer) {
      clearTimeout(this.stopSubscribeRetryTimer);
      this.stopSubscribeRetryTimer = null;
    }
    if (this.reconcileRetryTimer) {
      clearTimeout(this.reconcileRetryTimer);
      this.reconcileRetryTimer = null;
    }
    try {
      await this.redis.unsubscribe(
        ROOM_STOP_RUNTIME_CHANNEL,
        this.onRoomStopMessage,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to unsubscribe from ${ROOM_STOP_RUNTIME_CHANNEL}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async subscribeToRoomStopChannel(): Promise<void> {
    if (this.isDestroyed) return;
    try {
      await this.redis.subscribe(
        ROOM_STOP_RUNTIME_CHANNEL,
        this.onRoomStopMessage,
      );
      if (this.isDestroyed) {
        await this.redis
          .unsubscribe(ROOM_STOP_RUNTIME_CHANNEL, this.onRoomStopMessage)
          .catch(() => undefined);
        return;
      }
      this.hasCompletedInitialSubscribe = true;
      await this.runReconcileWithRetry();
    } catch (error) {
      this.logger.warn(
        `Failed to subscribe to ${ROOM_STOP_RUNTIME_CHANNEL}; retrying in ${ROOM_STOP_SUBSCRIBE_RETRY_MS}ms: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (!this.isDestroyed && !this.stopSubscribeRetryTimer) {
        this.stopSubscribeRetryTimer = setTimeout(() => {
          this.stopSubscribeRetryTimer = null;
          void this.subscribeToRoomStopChannel();
        }, ROOM_STOP_SUBSCRIBE_RETRY_MS);
        this.stopSubscribeRetryTimer.unref?.();
      }
    }
  }

  private async runReconcileWithRetry(): Promise<void> {
    if (this.isDestroyed) return;
    const allSucceeded = await this.reconcileOwnedMatches();
    if (this.reconcileRetryTimer) {
      clearTimeout(this.reconcileRetryTimer);
      this.reconcileRetryTimer = null;
    }
    if (!this.isDestroyed) {
      const delayMs = allSucceeded
        ? ROOM_STOP_RECONCILE_INTERVAL_MS
        : ROOM_STOP_SUBSCRIBE_RETRY_MS;
      this.reconcileRetryTimer = setTimeout(() => {
        this.reconcileRetryTimer = null;
        void this.runReconcileWithRetry();
      }, delayMs);
      this.reconcileRetryTimer.unref?.();
    }
  }

  private parseRoomStopPayload(raw: string): RoomStopRuntimePayload | null {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return null;
      const { roomId, matchId, terminatedAt } = parsed as {
        roomId?: unknown;
        matchId?: unknown;
        terminatedAt?: unknown;
      };
      if (typeof roomId !== "string" || roomId.trim().length === 0) {
        return null;
      }
      if (
        matchId !== null &&
        (typeof matchId !== "string" || matchId.trim().length === 0)
      ) {
        return null;
      }
      return {
        roomId,
        matchId,
        ...(typeof terminatedAt === "number" ? { terminatedAt } : {}),
      };
    } catch {
      return null;
    }
  }

  private async handleRoomStopMessage(raw: string): Promise<void> {
    const payload = this.parseRoomStopPayload(raw);
    if (!payload) {
      this.logger.warn(
        `Ignoring malformed ${ROOM_STOP_RUNTIME_CHANNEL} payload`,
      );
      return;
    }

    const { roomId, matchId } = payload;
    if (matchId && this.roundRunner.isMatchFinishing(matchId)) {
      this.logger.warn(
        `Ignoring ${ROOM_STOP_RUNTIME_CHANNEL} match stop for ${matchId}: natural finish is already in flight`,
      );
      await this.lobbyCountdown.clearCountdown(roomId).catch((error) => {
        this.logger.warn(
          `Failed to clear countdown for room ${roomId} during stop signal: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return;
    }

    try {
      await this.stopRoomRuntime(roomId, matchId);
    } catch (error) {
      this.logger.error(
        `Failed to stop local runtime for room ${roomId}${
          matchId ? ` (match ${matchId})` : ""
        } after ${ROOM_STOP_RUNTIME_CHANNEL}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async reconcileOwnedMatches(): Promise<boolean> {
    const ownedIds = this.matchOwnership.getOwnedMatchIds();
    if (ownedIds.length === 0) return true;

    let finishedMatches: Array<{ id: string; roomId: string }>;
    try {
      finishedMatches = await this.prisma.match.findMany({
        where: {
          id: { in: ownedIds },
          status: MatchStatus.FINISHED,
        },
        select: { id: true, roomId: true },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to reconcile owned matches after ${ROOM_STOP_RUNTIME_CHANNEL} subscribe: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }

    if (this.isDestroyed) return false;

    let allSucceeded = true;
    for (const match of finishedMatches) {
      if (this.isDestroyed) return false;
      if (this.roundRunner.isMatchFinishing(match.id)) continue;
      this.logger.warn(
        `Reconciling finished match ${match.id} in room ${match.roomId}: stopping local runtime and releasing lease`,
      );
      try {
        await this.stopRoomRuntime(match.roomId, match.id);
      } catch (error) {
        allSucceeded = false;
        this.logger.error(
          `Failed to stop reconciled finished match ${match.id} in room ${match.roomId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return allSucceeded;
  }

  /**
   * Inject the Socket.io server so lobby countdowns can be recovered on
   * boot. Called once during application bootstrap. Forwards to the lobby
   * countdown provider (which drains any buffered recovery).
   */
  setServer(server: Server) {
    this.server = server;
    this.lobbyCountdown.setServer(server);
    // B3b: drains buffered boot recovery + enables the orphan sweep to resume.
    this.matchOwnership.setServer(server);
  }

  async forceStartRoomMatch(
    roomId: string,
    server: Server,
    options?: { expectedHostId?: string; assertCanLaunch?: () => void },
  ) {
    return this.launchRoomMatch(roomId, server, {
      isAutoStart: false,
      ...(options?.expectedHostId !== undefined
        ? { expectedHostId: options.expectedHostId }
        : {}),
      ...(options?.assertCanLaunch
        ? { assertCanLaunch: options.assertCanLaunch }
        : {}),
    });
  }

  private async launchRoomMatch(
    roomId: string,
    server: Server,
    options: {
      isAutoStart: boolean;
      expectedHostId?: string;
      assertCanLaunch?: () => void;
    },
  ) {
    const room = await this.roomService.getRoom(roomId, { skipCache: true });
    if (
      options.expectedHostId !== undefined &&
      room.hostId !== options.expectedHostId
    ) {
      throw new RoomError(ErrorCode.NOT_ROOM_HOST);
    }
    options.assertCanLaunch?.();
    await this.validateRoomForLaunch(room, roomId, server, options.isAutoStart);

    let match:
      | Awaited<ReturnType<typeof this.matchService.createMatch>>
      | undefined = undefined;
    let ownershipAcquired = false;
    let launchGuardAborted = false;
    const checkLaunchGuard = options.assertCanLaunch
      ? () => {
          try {
            options.assertCanLaunch!();
          } catch (guardError) {
            launchGuardAborted = true;
            throw guardError;
          }
        }
      : undefined;

    try {
      checkLaunchGuard?.();
      await this.acquireRoomLaunchLock(
        roomId,
        options.expectedHostId,
        checkLaunchGuard,
      );

      checkLaunchGuard?.();
      emitRoomStatusUpdated(server, {
        roomId,
        roomStatus: RoomStatus.STARTING,
        currentMatchId: room.currentMatchId ?? null,
        updatedAt: Date.now(),
      });

      match = await this.matchService.createMatch(roomId);

      const acquired = await this.matchOwnership.acquireOnLaunch(
        match.id,
        roomId,
      );
      if (!acquired) {
        throw new Error(
          `launchRoomMatch: could not acquire owner lease for match ${match.id} (room ${roomId}); aborting launch`,
        );
      }
      ownershipAcquired = true;

      checkLaunchGuard?.();
      emitMatchStarting(
        server,
        roomId,
        match.id,
        GAME_CONFIG.COUNTDOWN_DURATION_MS / 1000,
      );

      checkLaunchGuard?.();
      await this.matchCommand.registerMatch(match.id, server);
      checkLaunchGuard?.();
      await this.roundRunner.startMatchLoop(match.id, roomId, server);

      return match;
    } catch (error) {
      await this.handleLaunchError(
        error,
        roomId,
        server,
        match,
        ownershipAcquired,
        launchGuardAborted,
      );
      /* c8 ignore next */
      throw error;
    }
  }

  private async validateRoomForLaunch(
    room: Awaited<ReturnType<typeof this.roomService.getRoom>>,
    roomId: string,
    server: Server,
    isAutoStart: boolean,
  ): Promise<void> {
    if (
      room.status !== RoomStatus.WAITING &&
      room.status !== RoomStatus.COUNTDOWN
    ) {
      throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
    }

    await this.lobbyCountdown.clearCountdown(roomId);

    if (room.players.length < GAME_CONFIG.MIN_PLAYERS_TO_START) {
      if (room.status !== RoomStatus.WAITING) {
        await this.roomService.updateRoomStatus(roomId, RoomStatus.WAITING);
      }

      if (isAutoStart) {
        emitWaitingRoomState(
          roomId,
          server,
          "NOT_ENOUGH_PLAYERS",
          RoomStatus.WAITING,
        );
      }

      throw new RoomError(ErrorCode.NOT_ENOUGH_PLAYERS);
    }
  }

  private async acquireRoomLaunchLock(
    roomId: string,
    expectedHostId?: string,
    assertCanLaunch?: () => void,
  ): Promise<void> {
    // B3 fix: atomic guard against the double-launch race.
    //
    // The previous flow was: re-fetch room (no lock) → check
    // status → `updateRoomStatus(STARTING)` (no lock) → call
    // `matchService.createMatch`. The same `launchRoomMatch`
    // is reachable from three independent paths — the public
    // auto-start timer, the host force-start, and the
    // `onModuleInit` recovery for expired countdowns. Two of
    // them firing for the same roomId at the same time could
    // both pass the status check, both call `updateRoomStatus`
    // (idempotent so no error), and both call `createMatch` →
    // two Match rows, two `MatchPlayer.createMany`, an
    // orphan `match:state:*` Redis key, and a corrupted
    // `currentMatchId` (the second `room.update` overwrites
    // the first).
    //
    // We close the race with the same `SELECT ... FOR UPDATE`
    // pattern that `RoomService.joinRoom` uses:
    //
    //   1. Open a Prisma transaction.
    //   2. Acquire a row-level lock on the Room.
    //   3. Re-check status (must be WAITING or COUNTDOWN) and
    //      `currentMatchId IS NULL` under the lock. A second
    //      caller that has been blocked on the lock will see
    //      either the already-set status (STARTING/IN_GAME)
    //      or the already-set `currentMatchId` and abort.
    //   4. Set `Room.status = STARTING` inside the transaction
    //      so a third caller (which could arrive between
    //      commit and `createMatch`) fails the status check.
    //   5. Commit, then call `matchService.createMatch` outside
    //      the transaction. `createMatch` writes `currentMatchId`
    //      in its own internal transaction; because we set
    //      `status = STARTING` first, any other caller that
    //      beats `createMatch` to its own FOR UPDATE will fail
    //      the status check.
    //
    // We do NOT set `currentMatchId` here because we don't have
    // the `match.id` yet — `createMatch` owns that field. Setting
    // `status = STARTING` is sufficient to make the race window
    // observable to concurrent callers.
    const updatedRoom = await this.prisma.$transaction(async (tx) => {
      const lockedRoom = await tx.$queryRaw<
        Array<{
          id: string;
          status: string;
          currentMatchId: string | null;
          hostId?: string;
        }>
      >`
        SELECT id, status, "currentMatchId", "hostId"
        FROM "rooms"
        WHERE id = ${roomId}
        FOR UPDATE
      `;
      if (lockedRoom.length === 0) {
        // Room was deleted between the outer read and the
        // in-transaction lock acquisition. Treat as
        // not-found so the caller gets a typed error.
        throw new RoomError(ErrorCode.ROOM_NOT_FOUND);
      }
      const locked = lockedRoom[0];
      if (expectedHostId !== undefined && locked.hostId !== expectedHostId) {
        // Host transferred between MatchHandler authorization and lock
        // acquisition; reject so the former host cannot start the room.
        throw new RoomError(ErrorCode.NOT_ROOM_HOST);
      }
      if (
        locked.status !== RoomStatus.WAITING &&
        locked.status !== RoomStatus.COUNTDOWN
      ) {
        throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
      }
      if (locked.currentMatchId !== null) {
        // A previous launch already set currentMatchId. Even
        // though `status` may still be WAITING (race window),
        // the lock holder is the canonical truth. Abort.
        throw new RoomError(ErrorCode.ROOM_ALREADY_STARTED);
      }
      assertCanLaunch?.();
      return tx.room.update({
        where: { id: roomId },
        data: { status: RoomStatus.STARTING },
        select: { code: true },
      });
    });
    try {
      await Promise.all([
        this.roomCache.invalidateRoomDetails(roomId, updatedRoom?.code),
        this.roomCache.invalidatePublicRooms(),
      ]);
    } catch (error) {
      // Room.status=STARTING is already committed; failing cache invalidation
      // must not abort launch and strand the room if Redis is briefly degraded.
      this.logger.warn(
        `Failed to invalidate room cache after acquiring launch lock for room ${roomId}`,
        error,
      );
    }
  }

  private isRaceLostError(error: unknown): boolean {
    return error instanceof RoomError
      ? error.code === ErrorCode.ROOM_ALREADY_STARTED
      : (error as Record<string, unknown>)?.code ===
          ErrorCode.ROOM_ALREADY_STARTED;
  }

  private isRoomNotFoundError(error: unknown): boolean {
    return error instanceof RoomError
      ? error.code === ErrorCode.ROOM_NOT_FOUND
      : (error as Record<string, unknown>)?.code === ErrorCode.ROOM_NOT_FOUND ||
          (error as Record<string, unknown>)?.message ===
            ErrorCode.ROOM_NOT_FOUND;
  }

  private isNotRoomHostError(error: unknown): boolean {
    return error instanceof RoomError
      ? error.code === ErrorCode.NOT_ROOM_HOST
      : (error as Record<string, unknown>)?.code === ErrorCode.NOT_ROOM_HOST;
  }

  private async handleLaunchError(
    error: unknown,
    roomId: string,
    server: Server,
    match:
      | Awaited<ReturnType<typeof this.matchService.createMatch>>
      | undefined,
    ownershipAcquired: boolean,
    launchGuardAborted = false,
  ): Promise<never> {
    if (this.isRaceLostError(error)) {
      this.logger.warn(
        `B3 race-lost: launchRoomMatch for room ${roomId} aborted because another thread won the launch. The winning thread's state (STARTING/IN_GAME) is preserved.`,
      );
      throw error;
    }

    if (this.isRoomNotFoundError(error)) {
      this.logger.warn(
        `Room ${roomId} not found during launch. Skipping revert/broadcast.`,
      );
      throw error;
    }

    if (this.isNotRoomHostError(error)) {
      this.logger.warn(
        `Launch rejected for room ${roomId}: caller is no longer host. Skipping revert/broadcast.`,
      );
      throw error;
    }

    this.logger.error(
      `Launch failed for room ${roomId}: ${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? error.stack : undefined,
    );

    if (match) {
      await this.cleanupOrphanedMatch(match, roomId, ownershipAcquired);
    }

    if (!launchGuardAborted) {
      await this.revertRoomStatusToWaiting(roomId, server);
    }
    throw error;
  }

  private async cleanupOrphanedMatch(
    match: { id: string },
    roomId: string,
    ownershipAcquired: boolean,
  ): Promise<void> {
    if (ownershipAcquired) {
      this.roundRunner.cancelMatchLoop(match.id);
      // Consumer đã được register sau khi acquire lease; dọn stream + dedup set
      // để nhánh launch-fail không để lại poll mồ côi và key rác trên Redis.
      this.matchCommand.deregisterMatch(match.id);
      try {
        await this.matchCommand.disposeStream(match.id);
      } catch (disposeError) {
        this.logger.error(
          `Failed to dispose command stream for match ${match.id} during launch rollback.`,
          disposeError instanceof Error ? disposeError.stack : undefined,
        );
      }
    }

    // Dọn bootstrap Redis (match:state / revision / caches) TRƯỚC khi release
    // lease để nhánh đã acquire ownership đi qua fencedStateDelete; khi không
    // có snapshot cục bộ, preserveIfOwned chỉ xóa nếu chưa có node khác giữ lease.
    try {
      await this.matchService.cleanupMatchRedisState(match.id, {
        preserveIfOwned: true,
      });
    } catch (redisCleanupError) {
      this.logger.error(
        `Failed to clean up Redis state for orphaned match ${match.id} during launch rollback.`,
        redisCleanupError instanceof Error
          ? redisCleanupError.stack
          : undefined,
      );
    }
    this.matchService.evictStateMachine(match.id);

    if (ownershipAcquired) {
      try {
        await this.matchOwnership.release(match.id);
      } catch (releaseError) {
        this.logger.error(
          `Failed to release owner lease for match ${match.id} during launch rollback.`,
          releaseError instanceof Error ? releaseError.stack : undefined,
        );
      }
    }

    try {
      this.logger.warn(
        `Deleting orphaned match ${match.id} for room ${roomId}`,
      );
      await this.prisma.match.delete({
        where: { id: match.id },
      });
    } catch (cleanupError) {
      this.logger.error(
        `Failed to delete orphaned match ${match.id}:`,
        cleanupError,
      );
    }
  }

  private async revertRoomStatusToWaiting(
    roomId: string,
    server: Server,
  ): Promise<void> {
    try {
      await this.roomService.updateRoomStatus(roomId, RoomStatus.WAITING, null);
      emitRoomStatusUpdated(server, {
        roomId,
        roomStatus: RoomStatus.WAITING,
        currentMatchId: null,
        updatedAt: Date.now(),
      });
    } catch (revertError) {
      this.logger.error(
        `Failed to revert Room ${roomId} status to WAITING after launch failure.`,
        revertError instanceof Error ? revertError.stack : undefined,
      );
    }
  }

  /**
   * Stops all in-process timers associated with a room and (optionally) its
   * active match. Called by the admin kill-switch before the room is torn
   * down. Does not touch DB or Redis — that is the orchestrator's job.
   * Unconditional: clears the lobby countdown even if the room is mid-WAITING.
   */
  async stopRoomRuntime(
    roomId: string,
    matchId: string | null,
    opts?: { cancelMatchBeforeClear?: boolean },
  ): Promise<void> {
    let firstError: unknown;
    let hasError = false;
    const captureError = (error: unknown) => {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    };

    if (
      opts?.cancelMatchBeforeClear &&
      matchId &&
      !this.roundRunner.isMatchFinishing(matchId)
    ) {
      this.roundRunner.cancelMatchLoop(matchId);
    }

    const clearCountdownPromise = (async () => {
      try {
        await this.lobbyCountdown.clearCountdown(roomId);
      } catch (error) {
        captureError(error);
      }
    })();

    const stopMatchPromise = async () => {
      if (!matchId) return;
      if (this.roundRunner.isMatchFinishing(matchId)) {
        this.logger.warn(
          `stopRoomRuntime: skipping match teardown for ${matchId} in room ${roomId} because natural finish is in flight`,
        );
        return;
      }
      this.roundRunner.cancelMatchLoop(matchId);
      // B2b: release the owner lease + match:active entry so recovery does not
      // adopt a match we intentionally tore down.
      try {
        await this.matchOwnership.release(matchId);
      } catch (error) {
        captureError(error);
      }
      // B4b: stop the command consumer + drop the stream/dedup set.
      this.matchCommand.deregisterMatch(matchId);
      if (!this.roundRunner.isMatchFinishing(matchId)) {
        this.matchService.evictStateMachine(matchId);
      }
      try {
        await this.matchCommand.disposeStream(matchId);
      } catch (error) {
        captureError(error);
      }
    };

    if (opts?.cancelMatchBeforeClear) {
      // System reset: run match teardown independently of clearCountdown so a
      // hung countdown Redis call cannot block consumer stop, SM eviction, or
      // lease release.
      await Promise.all([clearCountdownPromise, stopMatchPromise()]);
    } else {
      await clearCountdownPromise;
      await stopMatchPromise();
    }

    if (hasError) {
      throw firstError;
    }
  }

  /**
   * Terminates an active match through the server-authoritative path before
   * room membership teardown (e.g. private host-stale disband mid-match).
   * Cancels timers, appends MATCH_FINISHED on the in-memory state machine
   * when present (audit/replay), then persists Match+Room FINISHED via
   * matchService.finishMatch. Safe if the match is already finishing or gone.
   *
   * Returns the authoritative `FinishResult` (winnerId / totalRounds /
   * finishedAt from the state machine + `matchService.finishMatch` DB row)
   * for the caller to broadcast `ServerEvent.MATCH_FINISHED`. Returns
   * `null` when this call did NOT produce a result to emit — either an
   * in-flight natural finish already owns the emission (already-finishing
   * branch) or `matchService.finishMatch` was a no-op (idempotent guard).
   * The caller MUST skip its own emission in that case to guarantee
   * exactly one `MATCH_FINISHED` per match end.
   */
  async forceFinishMatchForDisband(
    matchId: string,
    roomId: string,
    expectedHostId?: string,
  ): Promise<FinishResult | null> {
    if (this.roundRunner.isMatchFinishing(matchId)) {
      return this.awaitInFlightNaturalFinish(matchId);
    }

    if (!this.matchOwnership.isOwner(matchId)) {
      return this.forwardForceFinishToOwner(matchId, roomId, expectedHostId);
    }

    const ownerSnapshot = this.matchOwnership.getOwnershipSnapshot(matchId);
    return this.executeForceFinishOnOwner(
      matchId,
      roomId,
      undefined,
      ownerSnapshot,
    );
  }

  private async isMatchAlreadyFinishedInDb(matchId: string): Promise<boolean> {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { status: true },
    });
    return !match || match.status === MatchStatus.FINISHED;
  }

  private async waitForMatchFinishedInDb(
    matchId: string,
    timeoutMs = DISBAND_FINISH_WAIT_TIMEOUT_MS,
    pollIntervalMs = DISBAND_FINISH_POLL_INTERVAL_MS,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (await this.isMatchAlreadyFinishedInDb(matchId)) {
        return true;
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

  private async forwardForceFinishToOwner(
    matchId: string,
    roomId: string,
    expectedHostId?: string,
  ): Promise<FinishResult | null> {
    let alreadyFinished: boolean;
    try {
      alreadyFinished = await this.isMatchAlreadyFinishedInDb(matchId);
    } catch (err) {
      this.logger.warn(
        `forceFinishMatchForDisband: DB status check failed for non-owner match ${matchId}; deferring disband: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "failed to verify canonical match status in DB",
      );
    }
    if (alreadyFinished) {
      this.logger.log(
        `forceFinishMatchForDisband: match ${matchId} is already FINISHED in DB on non-owner; skipping forward`,
      );
      return null;
    }

    let resolvedExpectedHostId = expectedHostId;
    if (!resolvedExpectedHostId) {
      try {
        const currentRoom = await this.roomService.getRoom(roomId, {
          skipCache: true,
        });
        resolvedExpectedHostId = currentRoom.hostId;
      } catch (err) {
        if (err instanceof RoomError && err.code === ErrorCode.ROOM_NOT_FOUND) {
          this.logger.log(
            `forceFinishMatchForDisband: room ${roomId} not found while resolving expectedHostId for match ${matchId}; skipping forward`,
          );
          return null;
        }
        this.logger.warn(
          `forceFinishMatchForDisband: failed to resolve expectedHostId for room ${roomId} match ${matchId}; deferring disband: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        throw new MatchDisbandDeferredError(
          matchId,
          "failed to resolve expected host before forwarding force_finish_match",
        );
      }
    }

    const env = makeCommandEnvelope({
      matchId,
      emittedByNodeId: this.matchCommand.getNodeId(),
      body: {
        type: "force_finish_match",
        expectedHostId: resolvedExpectedHostId,
        expiresAt: Date.now() + DISBAND_FINISH_WAIT_TIMEOUT_MS,
      },
    });
    try {
      await this.matchCommand.forward(env);
    } catch (err) {
      this.logger.warn(
        `forceFinishMatchForDisband: failed to forward force_finish_match for ${matchId}; deferring disband: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "failed to forward force_finish_match to owner",
      );
    }

    let confirmed = false;
    try {
      confirmed = await this.waitForMatchFinishedInDb(matchId);
    } catch (err) {
      this.logger.warn(
        `forceFinishMatchForDisband: DB wait failed for match ${matchId}; deferring disband: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "failed while waiting for canonical FINISHED status",
      );
    }
    if (!confirmed) {
      let stateJson: string | null;
      try {
        stateJson = await this.redis.get(stateKey(matchId));
      } catch (err) {
        this.logger.warn(
          `forceFinishMatchForDisband: canonical state check failed after forward timeout for ${matchId}; deferring disband: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        throw new MatchDisbandDeferredError(
          matchId,
          "timed out waiting for owner and failed to check canonical state",
        );
      }
      if (stateJson === null) {
        const orphanLease = await this.matchOwnership.acquireForOrphanDisband(
          matchId,
          roomId,
        );
        if (orphanLease === "acquired") {
          // Evict any stale T0 read-cache SM (e.g. from snapshot requests) so
          // orphan disband reads canonical Redis state instead of reviving it.
          this.matchService.evictStateMachine(matchId);
          this.logger.warn(
            `forceFinishMatchForDisband: acquired fenced lease for orphaned match ${matchId} with absent canonical state; executing force-finish`,
          );
          try {
            return await this.executeForceFinishOnOwner(matchId, roomId);
          } catch (err) {
            if (err instanceof MatchDisbandDeferredError) {
              throw err;
            }
            const reason = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `forceFinishMatchForDisband: orphan force-finish failed for ${matchId}; deferring disband: ${reason}`,
            );
            throw new MatchDisbandDeferredError(
              matchId,
              `orphan force-finish failed: ${reason}`,
            );
          }
        }
        if (orphanLease === "abort") {
          this.logger.error(
            `[ALERT][DISBAND_TOMBSTONED] forceFinishMatchForDisband: orphaned match ${matchId} (room ${roomId}) is tombstoned in Redis while DB is not FINISHED; deferring disband until ops requeues/terminates`,
          );
        } else {
          this.logger.warn(
            `forceFinishMatchForDisband: orphaned match ${matchId} lease acquire returned ${orphanLease}; deferring disband`,
          );
        }
      }
      this.logger.warn(
        `forceFinishMatchForDisband: timed out waiting for owner to finish match ${matchId} (eventId=${env.eventId}); deferring disband`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "timed out waiting for owner to persist FINISHED",
      );
    }

    return null;
  }

  private async awaitInFlightNaturalFinish(matchId: string): Promise<null> {
    this.logger.warn(
      `forceFinishMatchForDisband: match ${matchId} already finishing; skipping SM/DB finish`,
    );
    // B1.1: wait for the in-flight natural finish to complete before
    // returning, so the caller (e.g. PresenceService.sweep) does not
    // race ahead and disband the room while the finish transaction is
    // still persisting. Keep the loop and lease intact until it settles
    // so we do not revoke ownership out from under the natural finish.
    // Return null: the in-flight natural finish already broadcast its
    // own MATCH_FINISHED, so the caller MUST NOT re-emit.
    const ownerBeforeWait = this.matchOwnership.getOwnershipSnapshot(matchId);
    const resolvePostAwaitCleanup = (): "FULL" | "DEREGISTER_ONLY" | "NONE" => {
      const current = this.matchOwnership.getOwnershipSnapshot(matchId);
      if (current === undefined) {
        // Lease is already gone (natural finish or relinquish dropped it).
        // Never release or dispose the stream, but remove the local consumer.
        return "DEREGISTER_ONLY";
      }
      if (
        ownerBeforeWait !== undefined &&
        current.fence === ownerBeforeWait.fence &&
        current.leaseValue === ownerBeforeWait.leaseValue
      ) {
        return "FULL";
      }
      // A different lease (re-acquired or newly acquired) is active now.
      return "NONE";
    };
    try {
      await this.roundRunner.awaitFinish(matchId);
    } catch (err) {
      const action = resolvePostAwaitCleanup();
      if (action === "FULL") {
        // Clean up in-memory runtime bookkeeping (question IDs, expected
        // answers, runtime generation) after natural finish fails. Keep
        // disposeStream out of the error path so the stream stays available
        // for recovery.
        this.roundRunner.cancelMatchLoop(matchId);
        // Stop the local consumer and hand off ownership WITHOUT removing
        // match:active so another node can adopt and recover if natural
        // finish failed during DB persistence (preserve the stream too).
        this.matchCommand.deregisterMatch(matchId);
        await this.matchOwnership.handoffForRecovery(matchId);
      } else if (action === "DEREGISTER_ONLY") {
        this.roundRunner.cancelMatchLoop(matchId);
        this.matchCommand.deregisterMatch(matchId);
      } else {
        this.logger.warn(
          `forceFinishMatchForDisband: ownership changed while awaiting failed finish for ${matchId}; skipping cleanup to protect new runtime`,
        );
      }
      throw err;
    }
    this.logger.log(
      `forceFinishMatchForDisband: match ${matchId} awaited in-flight finish`,
    );
    // Defence-in-depth: natural finish should have cleaned the lease and
    // stream; if it aborted early (lease lost) release/drop residuals here.
    // If lease is already gone, only deregister the local consumer; if a new
    // lease is held, skip cleanup completely.
    const initialAction = resolvePostAwaitCleanup();
    if (initialAction === "DEREGISTER_ONLY") {
      this.roundRunner.cancelMatchLoop(matchId);
      this.matchCommand.deregisterMatch(matchId);
    }

    // Confirm DB reached terminal state for ALL post-await outcomes before
    // returning null to callers (e.g. PresenceService.disbandRoom) so a
    // natural finish that aborted on lease loss/handover cannot let disband
    // safety-net terminalize a live match owned by another node.
    let dbFinished: boolean;
    try {
      dbFinished = await this.isMatchAlreadyFinishedInDb(matchId);
    } catch (err) {
      if (initialAction === "FULL") {
        const postErrAction = resolvePostAwaitCleanup();
        if (postErrAction === "DEREGISTER_ONLY") {
          this.roundRunner.cancelMatchLoop(matchId);
          this.matchCommand.deregisterMatch(matchId);
        }
      }
      this.logger.warn(
        `forceFinishMatchForDisband: DB status check failed after awaitFinish for match ${matchId}; deferring disband: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "failed to verify canonical match status in DB after awaitFinish",
      );
    }

    if (initialAction !== "FULL") {
      if (!dbFinished) {
        this.logger.warn(
          `forceFinishMatchForDisband: match ${matchId} is not FINISHED in DB after awaitFinish (action=${initialAction}); deferring disband`,
        );
        throw new MatchDisbandDeferredError(
          matchId,
          "in-flight natural finish settled without persisting FINISHED",
        );
      }
      return null;
    }

    const postDbAction = resolvePostAwaitCleanup();
    if (postDbAction === "DEREGISTER_ONLY") {
      this.roundRunner.cancelMatchLoop(matchId);
      this.matchCommand.deregisterMatch(matchId);
      if (!dbFinished) {
        throw new MatchDisbandDeferredError(
          matchId,
          "in-flight natural finish settled without persisting FINISHED",
        );
      }
      return null;
    }
    if (postDbAction !== "FULL") {
      this.logger.warn(
        `forceFinishMatchForDisband: ownership changed while confirming DB status after awaitFinish for ${matchId}; skipping cleanup to protect new runtime`,
      );
      if (!dbFinished) {
        throw new MatchDisbandDeferredError(
          matchId,
          "in-flight natural finish settled without persisting FINISHED",
        );
      }
      return null;
    }
    if (!dbFinished) {
      this.logger.warn(
        `forceFinishMatchForDisband: match ${matchId} is not FINISHED in DB after awaitFinish with same lease still held; handing off for recovery`,
      );
      this.roundRunner.cancelMatchLoop(matchId);
      this.matchCommand.deregisterMatch(matchId);
      await this.matchOwnership.handoffForRecovery(matchId);
      throw new MatchDisbandDeferredError(
        matchId,
        "in-flight natural finish settled without persisting FINISHED",
      );
    }

    this.roundRunner.cancelMatchLoop(matchId);
    await this.matchOwnership.release(matchId);
    this.matchCommand.deregisterMatch(matchId);
    await this.matchCommand.disposeStream(matchId);
    return null;
  }

  private async executeForceFinishOnOwner(
    matchId: string,
    roomId: string,
    onDbFinishCommitted?: (result: FinishResult) => void,
    initialOwner?: { fence: number; leaseValue: string },
  ): Promise<FinishResult | null> {
    if (this.roundRunner.isMatchFinishing(matchId)) {
      return this.awaitInFlightNaturalFinish(matchId);
    }

    const ownerBeforeGetSm =
      initialOwner ?? this.matchOwnership.getOwnershipSnapshot(matchId);
    if (ownerBeforeGetSm === undefined) {
      this.logger.warn(
        `forceFinishMatchForDisband: ownership lost before force-finish for ${matchId}; deferring disband`,
      );
      throw new MatchDisbandDeferredError(
        matchId,
        "lost ownership before force-finish",
      );
    }

    this.roundRunner.cancelMatchLoop(matchId);

    // Keep the owner lease held while persisting the FINISHED SM state and
    // committing finishMatch() in DB, then release the lease + active index in
    // `finally` so no early release causes persistStateMachine to return RETRY
    // or drops match:active before terminal DB state lands.
    let totalRounds = 0;
    let finishWinnerId: string | null = null;
    let isAdminTermination = true;
    let handedOff = false;
    let dbFinished = false;
    let didFencedPersist = false;
    const hasOwnershipChanged = (): boolean => {
      const current = this.matchOwnership.getOwnershipSnapshot(matchId);
      return (
        current === undefined ||
        current.fence !== ownerBeforeGetSm.fence ||
        current.leaseValue !== ownerBeforeGetSm.leaseValue
      );
    };
    const cleanupUnfinishedOwner = async (context: string): Promise<void> => {
      if (hasOwnershipChanged()) {
        if (this.matchOwnership.getOwnershipSnapshot(matchId) === undefined) {
          this.matchService.evictStateMachine(matchId);
          try {
            this.matchCommand.deregisterMatch(matchId);
          } catch (deregisterErr) {
            this.logger.warn(
              `forceFinishMatchForDisband: deregisterMatch failed during ${context} for ${matchId}: ${
                deregisterErr instanceof Error
                  ? deregisterErr.message
                  : String(deregisterErr)
              }`,
            );
          }
          return;
        }
        this.logger.warn(
          `forceFinishMatchForDisband: ownership changed during ${context} for ${matchId}; skipping cleanup to protect new runtime`,
        );
        return;
      }
      this.matchService.evictStateMachine(matchId);
      try {
        this.matchCommand.deregisterMatch(matchId);
      } catch (deregisterErr) {
        this.logger.warn(
          `forceFinishMatchForDisband: deregisterMatch failed during ${context} for ${matchId}: ${
            deregisterErr instanceof Error
              ? deregisterErr.message
              : String(deregisterErr)
          }`,
        );
      }
      try {
        await this.matchOwnership.handoffForRecovery(matchId);
      } catch (handoffErr) {
        this.logger.warn(
          `forceFinishMatchForDisband: handoffForRecovery failed during ${context} for ${matchId}: ${
            handoffErr instanceof Error
              ? handoffErr.message
              : String(handoffErr)
          }`,
        );
      }
    };
    try {
      try {
        const stateMachine = await this.matchService.getStateMachine(matchId);
        if (stateMachine) {
          const smState = stateMachine.getState();
          const status = smState.status;
          if (status === MatchStatus.FINISHED) {
            // Preserve an already-persisted natural finish (or legacy blob with
            // a non-null winnerId) so direct disband and recovery retries agree
            // on winner + scoring mode.
            const resolved = resolveFinishedMatchOutcome(smState);
            isAdminTermination = resolved.isAdminTermination;
            finishWinnerId = resolved.winnerId;
          } else {
            if (stateMachine.canTransition(MatchStatus.FINISHED)) {
              stateMachine.transition(MatchStatus.FINISHED);
            }
            stateMachine.finishMatch({ adminTermination: true });
            const outcome =
              await this.matchService.persistStateMachine(matchId);
            if (outcome !== "APPLIED") {
              handedOff = true;
              this.logger.warn(
                `forceFinishMatchForDisband: persistStateMachine returned ${outcome} for match ${matchId}; handling unfinished cleanup without DB finish/stream disposal`,
              );
              await cleanupUnfinishedOwner(`${outcome} handoff`);
              throw new MatchDisbandDeferredError(matchId);
            }
            didFencedPersist = true;
          }
          totalRounds = stateMachine.getState().currentRoundNo;
        }
      } catch (error) {
        if (error instanceof MatchDisbandDeferredError) {
          throw error;
        }
        this.logger.warn(
          `forceFinishMatchForDisband: state-machine terminalization failed for match ${matchId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
      }

      // Re-check cancel/phase and lease identity after await getStateMachine()
      // (especially when it returned undefined or FINISHED and skipped
      // persistStateMachine) so a stale node never writes DB or disposes the
      // new owner's stream.
      if (this.roundRunner.isMatchFinishing(matchId)) {
        handedOff = true;
        return await this.awaitInFlightNaturalFinish(matchId);
      }
      if (hasOwnershipChanged()) {
        handedOff = true;
        if (this.matchOwnership.getOwnershipSnapshot(matchId) === undefined) {
          this.matchCommand.deregisterMatch(matchId);
        }
        this.logger.warn(
          `forceFinishMatchForDisband: ownership changed while awaiting state machine for ${matchId}; aborting DB finish and stream disposal`,
        );
        throw new MatchDisbandDeferredError(
          matchId,
          "lost ownership before finishMatch",
        );
      }
      if (!didFencedPersist) {
        const stillOwned = await this.matchOwnership.assertOwnership(matchId);
        if (!stillOwned || hasOwnershipChanged()) {
          handedOff = true;
          if (this.matchOwnership.getOwnershipSnapshot(matchId) === undefined) {
            this.matchCommand.deregisterMatch(matchId);
          }
          this.logger.warn(
            `forceFinishMatchForDisband: lease no longer held before finishMatch for ${matchId}; aborting DB finish and stream disposal`,
          );
          throw new MatchDisbandDeferredError(
            matchId,
            "lost ownership before finishMatch",
          );
        }
        if (this.roundRunner.isMatchFinishing(matchId)) {
          handedOff = true;
          return await this.awaitInFlightNaturalFinish(matchId);
        }
      }

      try {
        // Admin-termination flag: no score recompute; winnerId null unless a
        // natural finish was already persisted before disband ran.
        // Pass returnNullOnClaimMiss=true so a losing race returns null
        // and the caller skips duplicate MATCH_FINISHED emission.
        const match = await this.matchService.finishMatch(
          matchId,
          finishWinnerId,
          roomId,
          isAdminTermination,
          true,
          ...(onDbFinishCommitted
            ? [
                (committedMatch: {
                  id: string;
                  winnerId: string | null;
                  endedAt: Date | null;
                }) => {
                  onDbFinishCommitted({
                    matchId,
                    winnerId: committedMatch.winnerId ?? null,
                    totalRounds,
                    finishedAt: committedMatch.endedAt ?? new Date(),
                  });
                },
              ]
            : []),
        );
        dbFinished = true;
        const finishResult: FinishResult | null = match
          ? {
              matchId,
              winnerId: match.winnerId ?? null,
              totalRounds,
              finishedAt: match.endedAt ?? new Date(),
            }
          : null;
        // B4b: stop the command consumer + drop match:cmd / match:applied. Disband
        // does not go through stopRoomRuntime, so this path must clean them itself.
        this.matchCommand.deregisterMatch(matchId);
        await this.matchCommand.disposeStream(matchId);
        // Idempotent no-op (count: 0 in finishMatch): a prior finish
        // already won the race. Return null so the caller skips its
        // emission — the prior caller already broadcast MATCH_FINISHED.
        if (!finishResult) {
          this.logger.warn(
            `forceFinishMatchForDisband: match ${matchId} finishMatch returned null (idempotent no-op); caller will skip MATCH_FINISHED emission`,
          );
          return null;
        }
        return finishResult;
      } catch (error) {
        this.logger.warn(
          `forceFinishMatchForDisband: finishMatch failed for match ${matchId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
      }
    } finally {
      if (!handedOff) {
        if (dbFinished) {
          try {
            await this.matchOwnership.release(matchId);
          } catch (releaseErr) {
            this.logger.warn(
              `forceFinishMatchForDisband: lease release failed for match ${matchId} (returning committed finish result): ${
                releaseErr instanceof Error
                  ? releaseErr.message
                  : String(releaseErr)
              }`,
            );
          }
        } else {
          await cleanupUnfinishedOwner("error handoff");
        }
      }
    }
  }

  /**
   * Emits the ServerEvent.ROOM_TERMINATED notification to all sockets joined
   * to the room channel. Encapsulates the Server reference so the admin
   * service does not need direct socket access.
   */
  emitRoomTerminated(
    roomId: string,
    payload: { matchId: string | null; message?: string },
  ): void {
    if (!this.server) {
      this.logger.warn(
        `emitRoomTerminated: server not set, cannot emit for room ${roomId}`,
      );
      return;
    }
    emitRoomTerminated(this.server, roomId, payload);
  }

  // ============================================================
  // In-match runtime facade — thin delegators to MatchRoundRunner.
  // The socket handlers and admin service drive the live match through
  // GameLoopService; the implementation lives in MatchRoundRunner.
  // ============================================================

  cancelMatchLoop(matchId: string): void {
    this.roundRunner.cancelMatchLoop(matchId);
  }

  isMatchFinishing(matchId: string): boolean {
    return this.roundRunner.isMatchFinishing(matchId);
  }

  async handlePlayerDisconnect(
    matchId: string,
    userId: string,
    server: Server,
  ): Promise<void> {
    // B5: the owner-local path; the outcome is informational only — the
    // command-stream wrapper is the only consumer that needs the value to
    // decide XACK vs RETRY. We discard it here because the public contract
    // is fire-and-forget from `PresenceService.routeInGameDisconnect`.
    await this.roundRunner.handlePlayerDisconnect(matchId, userId, server);
  }

  async handleMatchPlayerLeft(
    matchId: string,
    roomId: string,
    userId: string,
    server: Server,
    reason: "LEFT" | "STALE" = "LEFT",
  ): Promise<void> {
    return this.roundRunner.handleMatchPlayerLeft(
      matchId,
      roomId,
      userId,
      server,
      reason,
    );
  }

  async checkEarlyTermination(
    matchId: string,
    roomId: string,
    server: Server,
  ): Promise<void> {
    return this.roundRunner.checkEarlyTermination(matchId, roomId, server);
  }
}

export { LOBBY_COUNTDOWN_INDEX_KEY as COUNTDOWN_INDEX_KEY } from "./game-loop.countdown-store";

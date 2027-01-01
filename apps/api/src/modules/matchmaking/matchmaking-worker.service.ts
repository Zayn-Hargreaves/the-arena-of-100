// ============================================================
// Matchmaking Worker Service - Background Matchmaker Loop
// ============================================================

import { randomUUID } from "node:crypto";
import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from "@nestjs/common";
import { Server } from "socket.io";
import {
  ErrorCode,
  GAME_CONFIG,
  MATCHMAKING_CONFIG,
  MatchStatus,
  ServerEvent,
  getPlayerChannel,
  getRoomChannel,
  type MatchmakingMatchedPayload,
  type MatchmakingStatusPayload,
} from "@arena/shared";
import {
  MATCHMAKING_WORKER_BATCH_TTL_MS,
  MatchmakingQueueStore,
  isMatchmakingResetError,
  type MatchmakingTicket,
} from "./matchmaking-queue.store";
import { BotService } from "./bot.service";
import {
  releaseBotReservations,
  releaseBotReservationsBestEffort,
  releaseRoomBotReservationsBestEffort,
  roomBotReservationsKey,
} from "./bot-reservation.store";
import { RoomService } from "../room/room.service";
import { GameLoopService } from "../match/game-loop.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { ClusterService } from "../cluster/cluster.service";
import { roomPlayersKey } from "../room/room-cache.store";
import { getRoomMembershipChannel } from "../room/room-channel";

const MATCHMAKING_LEADER_KEY = "matchmaking:leader";
const MATCHMAKING_LEADER_TTL_SEC = 5;
const MATCHMAKING_LEADER_FENCE_KEY = "matchmaking:leader:fence";
const SOCKET_JOIN_CONFIRM_TIMEOUT_MS = 500;
const SOCKET_JOIN_POLL_INTERVAL_MS = 25;
const WORKER_BATCH_RENEW_INTERVAL_MS = Math.floor(
  MATCHMAKING_WORKER_BATCH_TTL_MS / 3,
);
export const MAX_PENDING_MATCH_RECONCILIATIONS = 100;

export interface CanceledQueueNotification {
  socketId: string;
  queueAttemptId?: string | null;
  userId?: string | null;
}

@Injectable()
export class MatchmakingWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MatchmakingWorkerService.name);
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private isDestroyed = false;
  private server?: Server;
  private leaderToken?: string;
  private activeLaunches = 0;
  private launchLeaseRenewTimer: NodeJS.Timeout | null = null;
  private launchLeaseRenewInFlight = false;
  private readonly pendingBotCleanups = new Map<string, string[]>();
  private readonly pendingMatchReconciliations = new Map<
    string,
    { room: { id: string; code: string }; players: MatchmakingTicket[] }
  >();

  constructor(
    private readonly queueStore: MatchmakingQueueStore,
    private readonly botService: BotService,
    private readonly roomService: RoomService,
    private readonly gameLoopService: GameLoopService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly clusterService: ClusterService,
  ) {}

  setServer(server: Server): void {
    this.server = server;
  }

  /**
   * Emit an unqueued/canceled `MATCHMAKING_STATUS` payload to affected sockets
   * (e.g. when an admin system reset purges matchmaking queue/ticket keys).
   * With the Redis Socket.IO adapter attached, emits reach sockets across nodes.
   *
   * Preserves `queueAttemptId` when provided and explicitly sends `null` when
   * absent so clients never clear a newer queue attempt with an unattributed
   * cancellation notification.
   */
  notifyQueueCanceled(
    targets: readonly (string | CanceledQueueNotification)[],
  ): void {
    if (!this.server || targets.length === 0) return;

    const estimatedWaitSeconds = Math.floor(
      MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000,
    );
    const seen = new Set<string>();

    for (const target of targets) {
      const rawSocketId = typeof target === "string" ? target : target.socketId;
      const socketId =
        typeof rawSocketId === "string" && rawSocketId.trim().length > 0
          ? rawSocketId
          : "";
      const rawUserId = typeof target === "string" ? null : target.userId;
      const userId =
        typeof rawUserId === "string" && rawUserId.trim().length > 0
          ? rawUserId
          : null;
      if (!socketId && !userId) {
        continue;
      }
      const rawAttemptId =
        typeof target === "string" ? null : target.queueAttemptId;
      const queueAttemptId =
        typeof rawAttemptId === "string" && rawAttemptId.trim().length > 0
          ? rawAttemptId
          : null;
      const dedupeKey = `${socketId}\0${userId ?? ""}\0${queueAttemptId ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const canceledStatus: MatchmakingStatusPayload = {
        isQueued: false,
        queuedAt: null,
        elapsedSeconds: 0,
        estimatedWaitSeconds,
        playersInQueue: 0,
        queueAttemptId,
      };
      const emitTarget = userId
        ? this.buildPlayerEmitTargets(socketId, userId)
        : socketId;
      try {
        this.server
          .to(emitTarget)
          .emit(ServerEvent.MATCHMAKING_STATUS, canceledStatus);
      } catch (err) {
        this.logger.warn(
          `Failed to emit canceled MATCHMAKING_STATUS to socket ${socketId || getPlayerChannel(userId!)}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private buildPlayerEmitTargets(
    socketId: string,
    userId: string,
  ): string | string[] {
    const playerChannel = getPlayerChannel(userId);
    if (!socketId || socketId === playerChannel) {
      return playerChannel;
    }
    return [socketId, playerChannel];
  }

  onModuleInit() {
    this.isDestroyed = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, MATCHMAKING_CONFIG.TICK_INTERVAL_MS);
  }

  async onModuleDestroy() {
    this.isDestroyed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.activeLaunches = 0;
    this.stopLaunchLeaseRenewalTimer();
    if (this.leaderToken) {
      try {
        await this.redis.releaseLease(MATCHMAKING_LEADER_KEY, this.leaderToken);
      } catch {
        // best-effort cleanup on shutdown
      }
      this.leaderToken = undefined;
    }
  }

  /**
   * Acquire or renew matchmaking worker leadership across cluster instances.
   * Uses atomic acquireLeaseWithFence so non-leader ticks never increment the
   * fence counter when another node holds the lease.
   */
  private async acquireOrRenewLeadership(): Promise<string | null> {
    if (this.isDestroyed) {
      return null;
    }
    if (this.leaderToken) {
      const currentToken = this.leaderToken;
      const renewed = await this.redis.renewLease(
        MATCHMAKING_LEADER_KEY,
        currentToken,
        MATCHMAKING_LEADER_TTL_SEC,
      );
      if (this.isDestroyed) {
        if (renewed) {
          await this.redis
            .releaseLease(MATCHMAKING_LEADER_KEY, currentToken)
            .catch(() => undefined);
        }
        this.leaderToken = undefined;
        return null;
      }
      if (renewed) return currentToken;
      this.leaderToken = undefined;
    }
    const acquired = await this.redis.acquireLeaseWithFence(
      MATCHMAKING_LEADER_KEY,
      MATCHMAKING_LEADER_FENCE_KEY,
      this.clusterService.nodeId,
      MATCHMAKING_LEADER_TTL_SEC,
    );
    if (this.isDestroyed) {
      if (acquired) {
        await this.redis
          .releaseLease(MATCHMAKING_LEADER_KEY, acquired.leaseValue)
          .catch(() => undefined);
      }
      this.leaderToken = undefined;
      return null;
    }
    this.leaderToken = acquired ? acquired.leaseValue : undefined;
    return acquired ? acquired.leaseValue : null;
  }

  private startLaunchLeaseRenewal(): () => void {
    if (this.isDestroyed) {
      return () => undefined;
    }
    this.activeLaunches += 1;
    if (!this.launchLeaseRenewTimer && this.leaderToken) {
      const intervalMs = Math.max(
        1000,
        Math.floor((MATCHMAKING_LEADER_TTL_SEC * 1000) / 2),
      );
      this.launchLeaseRenewTimer = setInterval(() => {
        if (!this.leaderToken || this.launchLeaseRenewInFlight) {
          return;
        }
        const token = this.leaderToken;
        this.launchLeaseRenewInFlight = true;
        void this.redis
          .renewLease(MATCHMAKING_LEADER_KEY, token, MATCHMAKING_LEADER_TTL_SEC)
          .then((renewed) => {
            if (!renewed && this.leaderToken === token) {
              this.leaderToken = undefined;
              this.stopLaunchLeaseRenewalTimer();
              this.logger.warn(
                "Lost matchmaking leadership lease during in-flight launch",
              );
            }
          })
          .catch((err) => {
            this.logger.warn(
              "Failed to renew matchmaking leadership lease during launch",
              err,
            );
          })
          .finally(() => {
            this.launchLeaseRenewInFlight = false;
          });
      }, intervalMs);
      this.launchLeaseRenewTimer.unref?.();
    }

    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.activeLaunches = Math.max(0, this.activeLaunches - 1);
      if (this.activeLaunches === 0) {
        this.stopLaunchLeaseRenewalTimer();
      }
    };
  }

  private stopLaunchLeaseRenewalTimer(): void {
    if (this.launchLeaseRenewTimer) {
      clearInterval(this.launchLeaseRenewTimer);
      this.launchLeaseRenewTimer = null;
    }
  }

  /**
   * Periodic matchmaker tick.
   */
  async tick(): Promise<void> {
    if (!this.server || this.isProcessing || this.isDestroyed) {
      return;
    }

    this.isProcessing = true;
    try {
      const token = await this.acquireOrRenewLeadership();
      if (this.isDestroyed) {
        return;
      }
      if (!token) {
        // Pending reconciliations live in this node's local T0 map and are
        // read-only DB lookups + socket emits, so keep draining them even if
        // another node took leadership.
        if (
          this.pendingMatchReconciliations.size > 0 &&
          !(await this.queueStore.isResetInProgress()) &&
          !this.isDestroyed
        ) {
          await this.retryPendingMatchReconciliations();
        }
        return;
      }

      if (await this.queueStore.isResetInProgress()) return;
      if (this.isDestroyed) return;

      await this.retryPendingBotCleanups();
      if (this.isDestroyed) return;
      await this.retryPendingMatchReconciliations();
      if (this.isDestroyed) return;
      if (
        this.pendingMatchReconciliations.size >=
        MAX_PENDING_MATCH_RECONCILIATIONS
      ) {
        this.logger.warn(
          `Pending match reconciliations reached limit (${this.pendingMatchReconciliations.size}/${MAX_PENDING_MATCH_RECONCILIATIONS}); applying backpressure before processing new batches`,
        );
        return;
      }
      await this.processQueue();
    } catch (err) {
      this.logger.error("Error during matchmaking worker tick", err);
    } finally {
      this.isProcessing = false;
    }
  }

  private async processQueue(): Promise<void> {
    const batchId = `${this.clusterService.nodeId}:${randomUUID()}`;
    const enterStartedAt = Date.now();
    const entered = await this.queueStore.tryEnterWorkerBatch(batchId);
    if (!entered) {
      this.logger.warn(
        "System reset in progress; halting matchmaking batch before reading queue",
      );
      return;
    }

    let batchLeaseLost = false;
    let lastBatchConfirmedAt = enterStartedAt;
    let batchRenewInFlight = false;
    let batchRenewTimer: NodeJS.Timeout | null = null;

    const stopBatchRenewal = () => {
      if (batchRenewTimer) {
        clearInterval(batchRenewTimer);
        batchRenewTimer = null;
      }
    };

    const isBatchLeaseHeld = (): boolean => {
      if (batchLeaseLost) return false;
      if (
        Date.now() - lastBatchConfirmedAt >=
        MATCHMAKING_WORKER_BATCH_TTL_MS
      ) {
        batchLeaseLost = true;
        stopBatchRenewal();
        return false;
      }
      return true;
    };

    if (typeof this.queueStore.renewWorkerBatch === "function") {
      batchRenewTimer = setInterval(() => {
        if (batchLeaseLost || batchRenewInFlight) return;
        batchRenewInFlight = true;
        const renewStartedAt = Date.now();
        void this.queueStore
          .renewWorkerBatch(batchId)
          .then((held) => {
            if (!held) {
              batchLeaseLost = true;
              stopBatchRenewal();
              this.logger.warn(
                `Matchmaking worker batch ${batchId} marker expired or was removed; halting further batch writes`,
              );
              return;
            }
            lastBatchConfirmedAt = renewStartedAt;
          })
          .catch((renewErr) => {
            this.logger.warn(
              `Failed to renew matchmaking worker batch ${batchId}: ${
                renewErr instanceof Error ? renewErr.message : String(renewErr)
              }`,
            );
            if (
              Date.now() - lastBatchConfirmedAt >=
              MATCHMAKING_WORKER_BATCH_TTL_MS
            ) {
              batchLeaseLost = true;
              stopBatchRenewal();
            }
          })
          .finally(() => {
            batchRenewInFlight = false;
          });
      }, WORKER_BATCH_RENEW_INTERVAL_MS);
      batchRenewTimer.unref?.();
    }

    try {
      // Read/prune queue inside the batch scope so system reset waits for
      // getAllTickets' ZREM pruning before accepting new post-reset joins.
      const tickets = await this.queueStore.getAllTickets();
      if (tickets.length === 0 || !isBatchLeaseHeld()) {
        return;
      }

      // Sort by joinedAt ascending (longest waiting player first)
      tickets.sort((a, b) => a.joinedAt - b.joinedAt);

      const groups = this.buildMatchGroups(tickets, Date.now());
      if (groups.length === 0 || !isBatchLeaseHeld()) {
        return;
      }

      // Re-verify / renew leadership lease before popping tickets and launching matches
      const activeToken = await this.acquireOrRenewLeadership();
      if (!activeToken) {
        this.logger.warn(
          "Lost matchmaking leadership lease during queue processing; halting batch",
        );
        return;
      }

      await Promise.all(
        groups.map((selected) =>
          this.popAndLaunchGroup(selected, isBatchLeaseHeld),
        ),
      );
    } finally {
      stopBatchRenewal();
      await this.queueStore.leaveWorkerBatch(batchId).catch((leaveErr) => {
        this.logger.warn(
          `Failed to clear matchmaking worker batch ${batchId}: ${
            leaveErr instanceof Error ? leaveErr.message : String(leaveErr)
          }`,
        );
      });
    }
  }

  private buildMatchGroups(
    tickets: MatchmakingTicket[],
    now: number,
  ): MatchmakingTicket[][] {
    const matchedUserIds = new Set<string>();
    const groups: MatchmakingTicket[][] = [];

    for (const seed of tickets) {
      if (matchedUserIds.has(seed.userId)) {
        continue;
      }

      const selected = this.selectGroupForSeed(
        seed,
        tickets,
        matchedUserIds,
        now,
      );
      if (!selected) {
        continue;
      }

      for (const player of selected) {
        matchedUserIds.add(player.userId);
      }
      groups.push(selected);
    }

    return groups;
  }

  private selectGroupForSeed(
    seed: MatchmakingTicket,
    tickets: MatchmakingTicket[],
    matchedUserIds: ReadonlySet<string>,
    now: number,
  ): MatchmakingTicket[] | null {
    const seedWaitMs = Math.max(0, now - seed.joinedAt);
    const expansionSteps = Math.floor(
      seedWaitMs / MATCHMAKING_CONFIG.ELO_EXPANSION_INTERVAL_MS,
    );
    const seedEloWindow =
      MATCHMAKING_CONFIG.INITIAL_ELO_WINDOW +
      expansionSteps * MATCHMAKING_CONFIG.ELO_EXPANSION_STEP;

    const isTimedOut = seedWaitMs >= MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS;
    const seedCategory = seed.category ?? "ALL";

    const candidates = tickets.filter((t) => {
      if (matchedUserIds.has(t.userId)) return false;
      if ((t.category ?? "ALL") !== seedCategory) return false;
      return isTimedOut || Math.abs(t.elo - seed.elo) <= seedEloWindow;
    });

    const shouldMatch =
      candidates.length >= MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH ||
      (isTimedOut &&
        candidates.length >= MATCHMAKING_CONFIG.MIN_PLAYERS_TO_MATCH);

    return shouldMatch
      ? candidates.slice(0, MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH)
      : null;
  }

  private async popAndLaunchGroup(
    selected: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    if (!isBatchLeaseHeld()) {
      this.logger.warn(
        "Worker batch lease lost before popping tickets; skipping match group",
      );
      return;
    }
    const selectedIds = selected.map((p) => p.userId);
    const popped = await this.queueStore.atomicPopTickets(
      selectedIds,
      selected,
    );
    if (popped.length < MATCHMAKING_CONFIG.MIN_PLAYERS_TO_MATCH) {
      await this.requeueTicketsBestEffort(popped, isBatchLeaseHeld);
      return;
    }

    await this.launchMatchedGame(popped, isBatchLeaseHeld);
  }

  private async launchMatchedGame(
    players: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    const server = this.server;
    if (!server || players.length === 0) return;

    const stopLeaseRenewal = this.startLaunchLeaseRenewal();
    try {
      const host = players[0];
      // 1. Create PUBLIC room in Postgres (pre-room creation phase)
      const created = await this.createRoomOrRequeue(
        players,
        host,
        isBatchLeaseHeld,
      );
      if (!created) return;
      const { room, hostMembershipId } = created;

      let matchStarted = false;
      let rollbackPlayers: MatchmakingTicket[] = players;
      // Post-room creation phase: room is created in DB; failed player tickets are cleaned up and re-enqueued to queueStore
      try {
        // 2. Add remaining human players to the room and collect membership IDs
        const { successfulPlayers, membershipIdsByUserId } =
          await this.addRemainingHumanPlayers(
            room.id,
            host,
            hostMembershipId,
            players.slice(1),
            isBatchLeaseHeld,
          );
        rollbackPlayers = successfulPlayers;
        if (!isBatchLeaseHeld()) {
          await this.compensateLostLeaseRoom(
            room.id,
            successfulPlayers,
            "after adding human players",
          );
          return;
        }

        // 3. Auto-fill bots if enabled
        await this.autoFillBotsForRoom(
          room.id,
          room.code,
          successfulPlayers,
          isBatchLeaseHeld,
        );
        if (!isBatchLeaseHeld()) {
          await this.compensateLostLeaseRoom(
            room.id,
            successfulPlayers,
            "after auto-filling bots",
          );
          return;
        }

        // 3b. Reconcile room snapshot playerCount and invalidate derived caches
        // after direct human/bot RoomPlayer inserts so playerCount is not stuck at 1.
        try {
          await this.roomService.reconcileRoomCaches(room.id);
        } catch (cacheErr) {
          this.logger.warn(
            `Failed to reconcile room caches for matched room ${room.id}`,
            cacheErr,
          );
        }

        // 4. Join human player sockets to the room channel (and versioned membership channel)
        const joinResult = await this.joinPlayerSocketsToRoom(
          server,
          room.id,
          successfulPlayers,
          membershipIdsByUserId,
          isBatchLeaseHeld,
        );
        if (joinResult === "LEASE_LOST") {
          await this.compensateLostLeaseRoom(
            room.id,
            successfulPlayers,
            "during socket join",
          );
          return;
        }
        if (joinResult !== "JOINED") return;

        if (!isBatchLeaseHeld()) {
          await this.compensateLostLeaseRoom(
            room.id,
            successfulPlayers,
            "before starting matched room",
          );
          return;
        }

        // 5. Trigger game loop launch
        const match = await this.startRoomMatchOrRollback(
          server,
          room.id,
          successfulPlayers,
          isBatchLeaseHeld,
        );
        if (!match) return;
        matchStarted = true;

        if (!isBatchLeaseHeld()) {
          await this.reconcileMatchAfterLeaseLoss(
            server,
            room,
            match.id,
            successfulPlayers,
          );
          return;
        }

        // 6. Notify human clients via WebSocket
        this.notifyPlayersMatched(server, room, match.id, successfulPlayers);
      } catch (error) {
        if (!matchStarted) {
          if (!isBatchLeaseHeld()) {
            await this.compensateLostLeaseRoom(
              room.id,
              rollbackPlayers,
              "after unexpected launch error",
            );
          } else {
            await this.rollbackMatchedRoom(
              room.id,
              rollbackPlayers,
              "after unexpected launch error",
              isBatchLeaseHeld,
            );
          }
        }
        this.logger.error(
          `Failed to complete post-creation launch for room ${room.id}`,
          error,
        );
      }
    } finally {
      stopLeaseRenewal();
    }
  }

  private async createRoomOrRequeue(
    players: MatchmakingTicket[],
    host: MatchmakingTicket,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<{
    room: Awaited<ReturnType<RoomService["createRoom"]>>;
    hostMembershipId?: string;
  } | null> {
    if (!isBatchLeaseHeld()) {
      this.logger.warn(
        "Worker batch lease lost before room creation; canceling affected tickets without writing",
      );
      this.notifyQueueCanceled(
        players.map((player) => ({
          socketId: player.socketId,
          queueAttemptId: player.ticketId ?? null,
        })),
      );
      return null;
    }
    const category = host.category ?? "ALL";
    try {
      return await this.roomService.createRoomWithMembership(
        host.userId,
        "PUBLIC",
        GAME_CONFIG.MAX_PLAYERS,
        15,
        category,
        { skipAutoLeave: true },
      );
    } catch (error) {
      this.logger.error("Failed to create room for matched players", error);
      await this.requeueTicketsBestEffort(players, isBatchLeaseHeld);
      return null;
    }
  }

  private async isResetInProgressSafe(): Promise<boolean> {
    try {
      return await this.queueStore.isResetInProgress();
    } catch {
      return false;
    }
  }

  private async checkTicketQueueState(
    player: MatchmakingTicket,
  ): Promise<"QUEUED" | "ABSENT" | "UNKNOWN"> {
    if (typeof this.queueStore.getTicket !== "function") {
      return "ABSENT";
    }
    try {
      const current = await this.queueStore.getTicket(player.userId);
      if (!current) return "ABSENT";
      return current.joinSeq === player.joinSeq &&
        current.ticketId === player.ticketId &&
        current.socketId === player.socketId
        ? "QUEUED"
        : "ABSENT";
    } catch (checkErr) {
      this.logger.warn(
        `Failed to verify queue ticket state for user ${player.userId} after requeue error`,
        checkErr,
      );
      return "UNKNOWN";
    }
  }

  private async requeueTicketsBestEffort(
    players: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    await Promise.all(
      players.map(async (player) => {
        if (!isBatchLeaseHeld()) {
          this.logger.warn(
            `Worker batch lease lost before re-enqueueing user ${player.userId}; notifying canceled instead`,
          );
          this.notifyQueueCanceled([
            {
              socketId: player.socketId,
              queueAttemptId: player.ticketId ?? null,
              userId: player.userId,
            },
          ]);
          return;
        }
        try {
          const requeued = await this.queueStore.addTicketIfLatest(player);
          if (!requeued) {
            this.logger.log(
              `Skipped re-enqueue for superseded ticket of user ${player.userId}`,
            );
          }
        } catch (reErr) {
          this.logger.warn(
            `Failed to re-enqueue ticket for user ${player.userId}`,
            reErr,
          );
          const ticketState = isMatchmakingResetError(reErr)
            ? "ABSENT"
            : await this.checkTicketQueueState(player);
          if (ticketState === "ABSENT") {
            this.notifyQueueCanceled([
              {
                socketId: player.socketId,
                queueAttemptId: player.ticketId ?? null,
                userId: player.userId,
              },
            ]);
          }
        }
      }),
    );
  }

  private async addRemainingHumanPlayers(
    roomId: string,
    host: MatchmakingTicket,
    hostMembershipId: string | undefined,
    remainingPlayers: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<{
    successfulPlayers: MatchmakingTicket[];
    membershipIdsByUserId: Map<string, string>;
  }> {
    const membershipIdsByUserId = new Map<string, string>();
    if (hostMembershipId) {
      membershipIdsByUserId.set(host.userId, hostMembershipId);
    }

    const results = await Promise.all(
      remainingPlayers.map((player) =>
        this.addHumanPlayerToRoom(roomId, player, isBatchLeaseHeld),
      ),
    );
    const successfulPlayers: MatchmakingTicket[] = [host];
    for (const entry of results) {
      if (!entry) continue;
      successfulPlayers.push(entry.player);
      if (entry.membershipId) {
        membershipIdsByUserId.set(entry.player.userId, entry.membershipId);
      }
    }
    return { successfulPlayers, membershipIdsByUserId };
  }

  private cancelTicketsForLostLease(
    players: MatchmakingTicket[],
    stage: string,
    includePlayerChannel = false,
  ): void {
    this.logger.warn(
      `Worker batch lease lost ${stage}; halting launch and canceling affected tickets`,
    );
    this.notifyQueueCanceled(
      players.map((player) => ({
        socketId: player.socketId,
        queueAttemptId: player.ticketId ?? null,
        ...(includePlayerChannel ? { userId: player.userId } : {}),
      })),
    );
  }

  /**
   * Idempotent room-scoped compensation when worker batch lease is lost after
   * room creation: cancels affected tickets (never re-enqueues stale tickets),
   * deletes memberships + Redis player set entries, closes the room, and
   * releases bot reservations safely.
   */
  private async compensateLostLeaseRoom(
    roomId: string,
    players: MatchmakingTicket[],
    stage: string,
  ): Promise<void> {
    this.cancelTicketsForLostLease(players, stage);

    try {
      await this.prisma.roomPlayer.deleteMany({
        where: { roomId },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to delete RoomPlayer rows during lost-lease cleanup for room ${roomId}`,
        err,
      );
    }

    const userIds = players.map((player) => player.userId);
    if (userIds.length > 0) {
      try {
        await this.redis.srem(roomPlayersKey(roomId), ...userIds);
      } catch (err) {
        this.logger.warn(
          `Failed to remove Redis room members during lost-lease cleanup for room ${roomId}`,
          err,
        );
      }
    }

    let roomClosed = false;
    try {
      await this.roomService.disbandRoom(roomId);
      roomClosed = true;
    } catch (closeErr) {
      const code = (closeErr as { code?: unknown } | null)?.code;
      if (code === "P2025" || code === ErrorCode.ROOM_NOT_FOUND) {
        roomClosed = true;
      } else {
        this.logger.warn(
          `Failed to close room ${roomId} during lost-lease cleanup`,
          closeErr,
        );
      }
    }

    await this.releaseRoomBotReservationsSafely(roomId, { roomClosed });
  }

  private async retryPendingMatchReconciliations(): Promise<void> {
    if (!this.server || this.pendingMatchReconciliations.size === 0) return;

    const entries = Array.from(this.pendingMatchReconciliations.entries());
    await Promise.all(
      entries.map(([matchId, entry]) =>
        this.reconcileMatchAfterLeaseLoss(
          this.server!,
          entry.room,
          matchId,
          entry.players,
        ),
      ),
    );
  }

  /**
   * Reconciles a match after `forceStartRoomMatch` finishes with a lost batch
   * lease so every player receives either `MATCHMAKING_MATCHED` (match still
   * active) or a canceled `MATCHMAKING_STATUS` with `queueAttemptId` (match
   * definitively deleted/finished). Transient DB read errors are retained for
   * retry instead of falsely canceling an active match.
   */
  private async reconcileMatchAfterLeaseLoss(
    server: Server,
    room: { id: string; code: string },
    matchId: string,
    successfulPlayers: MatchmakingTicket[],
  ): Promise<void> {
    let matchRow: { id: string; status: string } | null;
    try {
      matchRow = await this.prisma.match.findUnique({
        where: { id: matchId },
        select: { id: true, status: true },
      });
    } catch (err) {
      this.pendingMatchReconciliations.set(matchId, {
        room,
        players: successfulPlayers,
      });
      this.logger.warn(
        `Failed to reconcile match ${matchId} in room ${room.id} after lease loss; retaining for retry`,
        err,
      );
      return;
    }

    this.pendingMatchReconciliations.delete(matchId);
    if (matchRow && matchRow.status !== MatchStatus.FINISHED) {
      this.notifyPlayersMatched(server, room, matchId, successfulPlayers, {
        includePlayerChannel: true,
      });
      return;
    }

    this.cancelTicketsForLostLease(
      successfulPlayers,
      `after forceStartRoomMatch reconciliation for room ${room.id}`,
      true,
    );
  }

  private async addHumanPlayerToRoom(
    roomId: string,
    player: MatchmakingTicket,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<{ player: MatchmakingTicket; membershipId?: string } | null> {
    if (!isBatchLeaseHeld()) {
      this.cancelTicketsForLostLease(
        [player],
        `before adding user ${player.userId} to room ${roomId}`,
      );
      return null;
    }
    try {
      const created = await this.prisma.roomPlayer.create({
        data: {
          roomId,
          userId: player.userId,
        },
      });
      if (!isBatchLeaseHeld()) {
        this.cancelTicketsForLostLease(
          [player],
          `after roomPlayer.create for user ${player.userId} in room ${roomId}`,
        );
        return null;
      }
      await this.redis.sadd(roomPlayersKey(roomId), player.userId);
      return {
        player,
        ...(created?.id ? { membershipId: created.id } : {}),
      };
    } catch (err) {
      this.logger.warn(
        `Failed to add human player ${player.userId} to matched room ${roomId}`,
        err,
      );
      return this.recoverOrRequeueHumanPlayer(roomId, player, isBatchLeaseHeld);
    }
  }

  private async recoverOrRequeueHumanPlayer(
    roomId: string,
    player: MatchmakingTicket,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<{ player: MatchmakingTicket; membershipId?: string } | null> {
    try {
      const existing = await this.prisma.roomPlayer.findUnique({
        where: {
          roomId_userId: {
            roomId,
            userId: player.userId,
          },
        },
      });

      if (existing) {
        if (!isBatchLeaseHeld()) {
          this.cancelTicketsForLostLease(
            [player],
            `after recovering user ${player.userId} in room ${roomId}`,
          );
          return null;
        }
        await this.redis.sadd(roomPlayersKey(roomId), player.userId);
        return {
          player,
          ...(existing.id ? { membershipId: existing.id } : {}),
        };
      }

      await this.failPlayerAndRequeue(roomId, player, isBatchLeaseHeld);
    } catch (recoveryErr) {
      this.logger.error(
        `Error during player-add recovery for user ${player.userId}`,
        recoveryErr,
      );
      await this.failPlayerAndRequeue(roomId, player, isBatchLeaseHeld);
    }
    return null;
  }

  private async autoFillBotsForRoom(
    roomId: string,
    roomCode: string,
    successfulPlayers: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    if (
      !MATCHMAKING_CONFIG.AUTO_FILL_BOTS ||
      successfulPlayers.length >= MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH ||
      !isBatchLeaseHeld()
    ) {
      return;
    }

    try {
      const neededBots =
        MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH - successfulPlayers.length;
      const avgElo = Math.round(
        successfulPlayers.reduce((sum, p) => sum + p.elo, 0) /
          successfulPlayers.length,
      );

      const bots = await this.botService.ensureBotUsers(
        neededBots,
        avgElo,
        roomId,
      );
      if (!isBatchLeaseHeld()) {
        this.logger.warn(
          `Worker batch lease lost after ensureBotUsers for room ${roomId}; skipping bot inserts`,
        );
        return;
      }
      const addResults = await Promise.all(
        bots.map((bot) =>
          this.addBotToRoom(roomId, bot.id, bot.username, isBatchLeaseHeld),
        ),
      );
      const releasableBotIds = bots
        .filter((_, index) => addResults[index] === "SAFE_TO_RELEASE")
        .map((bot) => bot.id);
      if (releasableBotIds.length > 0 && isBatchLeaseHeld()) {
        await releaseBotReservationsBestEffort(
          this.redis,
          releasableBotIds,
          roomId,
          this.logger,
        );
      }
      const botCount = addResults.filter((res) => res === "ADDED").length;
      this.logger.log(
        `Filled room ${roomCode} with ${botCount} AI bots (total ${successfulPlayers.length + botCount} players)`,
      );
    } catch (botErr) {
      if (isBatchLeaseHeld()) {
        await this.releaseRoomBotReservationsSafely(roomId);
      }
      this.logger.warn(
        `Failed to auto-fill bots for matched room ${roomId}`,
        botErr,
      );
    }
  }

  private async addBotToRoom(
    roomId: string,
    botId: string,
    botUsername: string,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<"ADDED" | "SAFE_TO_RELEASE" | "KEEP_RESERVATION"> {
    if (!isBatchLeaseHeld()) {
      return "KEEP_RESERVATION";
    }
    let roomPlayerCreated = false;
    try {
      await this.prisma.roomPlayer.create({
        data: {
          roomId,
          userId: botId,
        },
      });
      roomPlayerCreated = true;
      if (!isBatchLeaseHeld()) {
        this.logger.warn(
          `Worker batch lease lost after creating bot ${botUsername} in room ${roomId}; skipping Redis sadd`,
        );
        return "KEEP_RESERVATION";
      }
      await this.redis.sadd(roomPlayersKey(roomId), botId);
      return "ADDED";
    } catch (err) {
      this.logger.warn(
        `Failed to add bot ${botUsername} to matched room ${roomId}`,
        err,
      );
      if (roomPlayerCreated) {
        // Delete the newly created RoomPlayer before allowing reservation
        // release; if cleanup fails, keep the reservation so no other room
        // can claim a bot that still has an active RoomPlayer row.
        try {
          await this.prisma.roomPlayer.deleteMany({
            where: { roomId, userId: botId },
          });
          return "SAFE_TO_RELEASE";
        } catch (cleanupErr) {
          this.logger.warn(
            `Failed to clean up RoomPlayer for bot ${botUsername} in room ${roomId}; keeping bot reservation`,
            cleanupErr,
          );
          return "KEEP_RESERVATION";
        }
      }
      return isPrismaUniqueViolation(err)
        ? "KEEP_RESERVATION"
        : "SAFE_TO_RELEASE";
    }
  }

  private async retryPendingBotCleanups(): Promise<void> {
    if (this.pendingBotCleanups.size === 0) return;

    const roomIds = Array.from(this.pendingBotCleanups.keys());
    await Promise.all(
      roomIds.map((roomId) => this.releaseRoomBotReservationsSafely(roomId)),
    );
  }

  /**
   * Release room bot reservations only when the room is closed (FINISHED) or
   * the bots' active RoomPlayer rows and Redis room-player set entries have
   * been confirmed deleted. Failures are retained for retry on subsequent ticks.
   */
  private async releaseRoomBotReservationsSafely(
    roomId: string,
    opts: { roomClosed?: boolean } = {},
  ): Promise<void> {
    if (opts.roomClosed) {
      this.pendingBotCleanups.delete(roomId);
      await releaseRoomBotReservationsBestEffort(
        this.redis,
        roomId,
        this.logger,
      );
      return;
    }

    const previouslyTracked = this.pendingBotCleanups.get(roomId) ?? [];
    let reservedBotIds: string[];
    try {
      const fromIndex = await this.redis.smembers(
        roomBotReservationsKey(roomId),
      );
      reservedBotIds = Array.from(
        new Set([
          ...previouslyTracked,
          ...(Array.isArray(fromIndex) ? fromIndex : []),
        ]),
      );
    } catch (err) {
      this.pendingBotCleanups.set(roomId, previouslyTracked);
      this.logger.warn(
        `Failed to inspect bot reservations for room ${roomId}; keeping reservations for retry`,
        err,
      );
      return;
    }
    if (reservedBotIds.length === 0) {
      this.pendingBotCleanups.delete(roomId);
      return;
    }

    try {
      await this.prisma.roomPlayer.deleteMany({
        where: {
          roomId,
          userId: { in: reservedBotIds },
        },
      });
      await this.redis.srem(roomPlayersKey(roomId), ...reservedBotIds);
      await releaseBotReservations(this.redis, reservedBotIds, roomId);
      this.pendingBotCleanups.delete(roomId);
    } catch (cleanupErr) {
      this.pendingBotCleanups.set(roomId, reservedBotIds);
      this.logger.warn(
        `Failed to clean up bot RoomPlayers/Redis membership for room ${roomId}; keeping bot reservations for retry`,
        cleanupErr,
      );
    }
  }

  private async joinPlayerSocketsToRoom(
    server: Server,
    roomId: string,
    successfulPlayers: MatchmakingTicket[],
    membershipIdsByUserId?: ReadonlyMap<string, string>,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<"JOINED" | "ROLLED_BACK" | "LEASE_LOST"> {
    if (typeof server.in !== "function") {
      return "JOINED";
    }

    if (!isBatchLeaseHeld()) {
      return "LEASE_LOST";
    }

    const roomChannel = getRoomChannel(roomId);
    try {
      // Socket.IO v4 types `socketsJoin` as `void`, while some adapters/test mocks
      // return a Promise; wrapping in `Promise.resolve` handles both safely.
      await Promise.all(
        successfulPlayers.map(async (player) => {
          if (!isBatchLeaseHeld()) return;
          const membershipId = membershipIdsByUserId?.get(player.userId);
          if (membershipId) {
            await Promise.resolve(
              server
                .in(player.socketId)
                .socketsJoin(
                  getRoomMembershipChannel(roomId, player.userId, membershipId),
                ),
            );
          }
          if (!isBatchLeaseHeld()) return;
          await Promise.resolve(
            server.in(player.socketId).socketsJoin(roomChannel),
          );
        }),
      );
      if (!isBatchLeaseHeld()) {
        return "LEASE_LOST";
      }
      await this.confirmRoomSocketMembership(
        server,
        roomChannel,
        successfulPlayers.map((player) => player.socketId),
      );
      if (!isBatchLeaseHeld()) {
        return "LEASE_LOST";
      }
      return "JOINED";
    } catch (joinErr) {
      this.logger.error(`Failed to join sockets to room ${roomId}`, joinErr);
      await this.rollbackMatchedRoom(
        roomId,
        successfulPlayers,
        "after socket join failure",
        isBatchLeaseHeld,
      );
      return "ROLLED_BACK";
    }
  }

  /**
   * With @socket.io/redis-adapter, `socketsJoin` publishes asynchronously over
   * Redis and returns `void`. Poll `fetchSockets` up to a bounded timeout so
   * cross-node sockets are confirmed in `room:<id>` before `forceStartRoomMatch`
   * broadcasts initial room/match events.
   */
  private async confirmRoomSocketMembership(
    server: Server,
    roomChannel: string,
    expectedSocketIds: string[],
  ): Promise<void> {
    if (expectedSocketIds.length === 0) return;

    const roomOperator = server.in(roomChannel);
    const fetchSockets = roomOperator.fetchSockets.bind(roomOperator);
    const deadline = Date.now() + SOCKET_JOIN_CONFIRM_TIMEOUT_MS;
    const missingSocketIds = await this.pollMissingRoomSockets(
      fetchSockets,
      expectedSocketIds,
      deadline,
    );

    if (missingSocketIds.length > 0) {
      this.logger.warn(
        `Timed out after ${SOCKET_JOIN_CONFIRM_TIMEOUT_MS}ms confirming room membership in ${roomChannel} for sockets [${missingSocketIds.join(", ")}]; proceeding with match start`,
      );
    }
  }

  private async pollMissingRoomSockets(
    fetchSockets: () => Promise<Array<{ id: string }>>,
    expectedSocketIds: string[],
    deadline: number,
    lastMissingSocketIds: string[] = expectedSocketIds,
  ): Promise<string[]> {
    const remainingMs = Math.max(1, deadline - Date.now());
    const sockets = await this.fetchSocketsWithTimeout(
      fetchSockets,
      remainingMs,
    );
    if (sockets === null) return lastMissingSocketIds;

    const joinedIds = new Set(sockets.map((socket) => socket.id));
    const missingSocketIds = expectedSocketIds.filter(
      (id) => !joinedIds.has(id),
    );
    if (missingSocketIds.length === 0) return [];

    const waitMs = Math.min(
      SOCKET_JOIN_POLL_INTERVAL_MS,
      deadline - Date.now(),
    );
    if (waitMs <= 0) return missingSocketIds;

    await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    return this.pollMissingRoomSockets(
      fetchSockets,
      expectedSocketIds,
      deadline,
      missingSocketIds,
    );
  }

  private async fetchSocketsWithTimeout(
    fetchSockets: () => Promise<Array<{ id: string }>>,
    timeoutMs: number,
  ): Promise<Array<{ id: string }> | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fetchSockets(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async startRoomMatchOrRollback(
    server: Server,
    roomId: string,
    successfulPlayers: MatchmakingTicket[],
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<{ id: string } | null> {
    if (!isBatchLeaseHeld()) {
      await this.compensateLostLeaseRoom(
        roomId,
        successfulPlayers,
        `before forceStartRoomMatch for room ${roomId}`,
      );
      return null;
    }
    let match: { id: string } | null = null;
    try {
      match = await this.gameLoopService.forceStartRoomMatch(roomId, server, {
        assertCanLaunch: () => {
          if (!isBatchLeaseHeld()) {
            throw new Error(
              `Worker batch lease lost while launching room ${roomId}`,
            );
          }
        },
      });
    } catch (launchErr) {
      this.logger.error(
        `Failed to forceStartRoomMatch for matched room ${roomId}`,
        launchErr,
      );
    }

    if (!match) {
      if (!isBatchLeaseHeld()) {
        await this.compensateLostLeaseRoom(
          roomId,
          successfulPlayers,
          `after aborted forceStartRoomMatch for room ${roomId}`,
        );
        return null;
      }
      await this.rollbackMatchedRoom(
        roomId,
        successfulPlayers,
        "after match start failure",
        isBatchLeaseHeld,
      );
      return null;
    }

    return match;
  }

  private async rollbackMatchedRoom(
    roomId: string,
    players: MatchmakingTicket[],
    reason: string,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    await Promise.all(
      players.map((player) =>
        this.failPlayerAndRequeue(roomId, player, isBatchLeaseHeld),
      ),
    );
    let roomClosed = false;
    try {
      await this.roomService.disbandRoom(roomId);
      roomClosed = true;
    } catch (closeErr) {
      this.logger.warn(`Failed to close room ${roomId} ${reason}`, closeErr);
    }
    await this.releaseRoomBotReservationsSafely(roomId, { roomClosed });
  }

  private notifyPlayersMatched(
    server: Server,
    room: { id: string; code: string },
    matchId: string,
    successfulPlayers: MatchmakingTicket[],
    options?: { includePlayerChannel?: boolean },
  ): void {
    for (const player of successfulPlayers) {
      const payload: MatchmakingMatchedPayload = {
        roomId: room.id,
        roomCode: room.code,
        matchId,
        queueAttemptId: player.ticketId,
      };
      const target = options?.includePlayerChannel
        ? this.buildPlayerEmitTargets(player.socketId, player.userId)
        : player.socketId;
      server.to(target).emit(ServerEvent.MATCHMAKING_MATCHED, payload);
    }

    this.logger.log(
      `Match formed for room ${room.code} with ${successfulPlayers.length} real players (matchId=${matchId}). Starting match loop...`,
    );
  }

  private async failPlayerAndRequeue(
    roomId: string,
    player: MatchmakingTicket,
    isBatchLeaseHeld: () => boolean = () => true,
  ): Promise<void> {
    let requeued = false;
    try {
      await this.prisma.roomPlayer.deleteMany({
        where: {
          roomId,
          userId: player.userId,
        },
      });
      await this.redis.srem(roomPlayersKey(roomId), player.userId);

      if (!isBatchLeaseHeld()) {
        this.logger.warn(
          `Worker batch lease lost before re-enqueueing user ${player.userId}; notifying canceled instead`,
        );
        this.notifyQueueCanceled([
          {
            socketId: player.socketId,
            queueAttemptId: player.ticketId ?? null,
            userId: player.userId,
          },
        ]);
        return;
      }

      try {
        requeued = await this.queueStore.addTicketIfLatest(player);
        if (!requeued) {
          this.logger.log(
            `Skipped re-enqueue for superseded ticket of user ${player.userId}`,
          );
          return;
        }
      } catch (reErr) {
        this.logger.warn(
          `Failed to re-enqueue ticket for user ${player.userId}`,
          reErr,
        );
        const ticketState = isMatchmakingResetError(reErr)
          ? "ABSENT"
          : await this.checkTicketQueueState(player);
        if (ticketState === "QUEUED") {
          requeued = true;
        } else if (ticketState === "ABSENT") {
          this.notifyQueueCanceled([
            {
              socketId: player.socketId,
              queueAttemptId: player.ticketId ?? null,
              userId: player.userId,
            },
          ]);
        }
        if (
          isMatchmakingResetError(reErr) ||
          (await this.isResetInProgressSafe())
        ) {
          return;
        }
      }
    } catch (cleanupErr) {
      this.logger.warn(
        `Failed to clean up room player state for user ${player.userId} before requeue`,
        cleanupErr,
      );
      this.notifyQueueCanceled([
        {
          socketId: player.socketId,
          queueAttemptId: player.ticketId ?? null,
          userId: player.userId,
        },
      ]);
    }

    if (requeued) {
      const elapsedMs = Math.max(0, Date.now() - player.joinedAt);
      const elapsedSeconds = Math.floor(elapsedMs / 1000);
      let count = 1;
      try {
        count = await this.queueStore.getQueueCount();
      } catch {
        // fallback to default count
      }
      const status: MatchmakingStatusPayload = {
        isQueued: true,
        queuedAt: player.joinedAt,
        elapsedSeconds,
        estimatedWaitSeconds: Math.max(
          0,
          Math.floor((MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS - elapsedMs) / 1000),
        ),
        playersInQueue: count,
        queueAttemptId: player.ticketId,
      };
      this.server
        ?.to(player.socketId)
        .emit(ServerEvent.MATCHMAKING_STATUS, status);
    } else {
      this.server?.to(player.socketId).emit(ServerEvent.ERROR, {
        code: ErrorCode.INTERNAL_ERROR,
        message: "Failed to join matched room",
      });
    }
  }
}

function isPrismaUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: unknown }).code === "P2002";
}

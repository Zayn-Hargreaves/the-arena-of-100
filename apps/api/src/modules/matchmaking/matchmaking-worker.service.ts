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
  RoomStatus,
  ServerEvent,
  getRoomChannel,
  type MatchmakingMatchedPayload,
  type MatchmakingStatusPayload,
} from "@arena/shared";
import {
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

@Injectable()
export class MatchmakingWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MatchmakingWorkerService.name);
  private timer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private server?: Server;
  private leaderToken?: string;
  private readonly pendingBotCleanups = new Map<string, string[]>();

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
   */
  notifyQueueCanceled(socketIds: readonly string[]): void {
    if (!this.server || socketIds.length === 0) return;

    const canceledStatus: MatchmakingStatusPayload = {
      isQueued: false,
      queuedAt: null,
      elapsedSeconds: 0,
      estimatedWaitSeconds: Math.floor(
        MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000,
      ),
      playersInQueue: 0,
    };

    const uniqueSocketIds = new Set(
      socketIds.filter((id) => typeof id === "string" && id.trim().length > 0),
    );
    for (const socketId of uniqueSocketIds) {
      try {
        this.server
          .to(socketId)
          .emit(ServerEvent.MATCHMAKING_STATUS, canceledStatus);
      } catch (err) {
        this.logger.warn(
          `Failed to emit canceled MATCHMAKING_STATUS to socket ${socketId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.tick();
    }, MATCHMAKING_CONFIG.TICK_INTERVAL_MS);
  }

  async onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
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
   */
  private async acquireOrRenewLeadership(): Promise<string | null> {
    if (this.leaderToken) {
      const renewed = await this.redis.renewLease(
        MATCHMAKING_LEADER_KEY,
        this.leaderToken,
        MATCHMAKING_LEADER_TTL_SEC,
      );
      if (renewed) return this.leaderToken;
      this.leaderToken = undefined;
    }
    const fence = await this.redis.incr(MATCHMAKING_LEADER_FENCE_KEY);
    const token = `${this.clusterService.nodeId}:${fence}`;
    const acquired = await this.redis.acquireLease(
      MATCHMAKING_LEADER_KEY,
      token,
      MATCHMAKING_LEADER_TTL_SEC,
    );
    this.leaderToken = acquired ? token : undefined;
    return acquired ? token : null;
  }

  /**
   * Periodic matchmaker tick.
   */
  async tick(): Promise<void> {
    if (!this.server || this.isProcessing) {
      return;
    }

    this.isProcessing = true;
    try {
      const token = await this.acquireOrRenewLeadership();
      if (!token) return;

      if (await this.queueStore.isResetInProgress()) return;

      await this.retryPendingBotCleanups();
      await this.processQueue();
    } catch (err) {
      this.logger.error("Error during matchmaking worker tick", err);
    } finally {
      this.isProcessing = false;
    }
  }

  private async processQueue(): Promise<void> {
    const tickets = await this.queueStore.getAllTickets();
    if (tickets.length === 0) {
      return;
    }

    // Sort by joinedAt ascending (longest waiting player first)
    tickets.sort((a, b) => a.joinedAt - b.joinedAt);

    const groups = this.buildMatchGroups(tickets, Date.now());
    if (groups.length === 0) {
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

    const batchId = `${this.clusterService.nodeId}:${randomUUID()}`;
    const entered = await this.queueStore.tryEnterWorkerBatch(batchId);
    if (!entered) {
      this.logger.warn(
        "System reset in progress; halting matchmaking batch before popping tickets",
      );
      return;
    }

    try {
      await Promise.all(
        groups.map((selected) => this.popAndLaunchGroup(selected)),
      );
    } finally {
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
  ): Promise<void> {
    const selectedIds = selected.map((p) => p.userId);
    const popped = await this.queueStore.atomicPopTickets(
      selectedIds,
      selected,
    );
    if (popped.length < MATCHMAKING_CONFIG.MIN_PLAYERS_TO_MATCH) {
      await this.requeueTicketsBestEffort(popped);
      return;
    }

    await this.launchMatchedGame(popped);
  }

  private async launchMatchedGame(players: MatchmakingTicket[]): Promise<void> {
    const server = this.server;
    if (!server || players.length === 0) return;

    const host = players[0];
    // 1. Create PUBLIC room in Postgres (pre-room creation phase)
    const created = await this.createRoomOrRequeue(players, host);
    if (!created) return;
    const { room, hostMembershipId } = created;

    let matchStarted = false;
    // Post-room creation phase: room is created in DB; failed player tickets are cleaned up and re-enqueued to queueStore
    try {
      // 2. Add remaining human players to the room and collect membership IDs
      const { successfulPlayers, membershipIdsByUserId } =
        await this.addRemainingHumanPlayers(
          room.id,
          host,
          hostMembershipId,
          players.slice(1),
        );

      // 3. Auto-fill bots if enabled
      await this.autoFillBotsForRoom(room.id, room.code, successfulPlayers);

      // 4. Join human player sockets to the room channel (and versioned membership channel)
      const joined = await this.joinPlayerSocketsToRoom(
        server,
        room.id,
        successfulPlayers,
        membershipIdsByUserId,
      );
      if (!joined) return;

      // 5. Trigger game loop launch
      const match = await this.startRoomMatchOrRollback(
        server,
        room.id,
        successfulPlayers,
      );
      if (!match) return;
      matchStarted = true;

      // 6. Notify human clients via WebSocket
      this.notifyPlayersMatched(server, room, match.id, successfulPlayers);
    } catch (error) {
      if (!matchStarted) {
        await this.releaseRoomBotReservationsSafely(room.id);
      }
      this.logger.error(
        `Failed to complete post-creation launch for room ${room.id}`,
        error,
      );
    }
  }

  private async createRoomOrRequeue(
    players: MatchmakingTicket[],
    host: MatchmakingTicket,
  ): Promise<{
    room: Awaited<ReturnType<RoomService["createRoom"]>>;
    hostMembershipId?: string;
  } | null> {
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
      await this.requeueTicketsBestEffort(players);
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

  private async requeueTicketsBestEffort(
    players: MatchmakingTicket[],
  ): Promise<void> {
    await Promise.all(
      players.map(async (player) => {
        try {
          await this.queueStore.addTicket(player);
        } catch (reErr) {
          this.logger.warn(
            `Failed to re-enqueue ticket for user ${player.userId}`,
            reErr,
          );
          if (
            isMatchmakingResetError(reErr) ||
            (await this.isResetInProgressSafe())
          ) {
            this.notifyQueueCanceled([player.socketId]);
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
        this.addHumanPlayerToRoom(roomId, player),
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

  private async addHumanPlayerToRoom(
    roomId: string,
    player: MatchmakingTicket,
  ): Promise<{ player: MatchmakingTicket; membershipId?: string } | null> {
    try {
      const created = await this.prisma.roomPlayer.create({
        data: {
          roomId,
          userId: player.userId,
        },
      });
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
      return this.recoverOrRequeueHumanPlayer(roomId, player);
    }
  }

  private async recoverOrRequeueHumanPlayer(
    roomId: string,
    player: MatchmakingTicket,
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
        await this.redis.sadd(roomPlayersKey(roomId), player.userId);
        return {
          player,
          ...(existing.id ? { membershipId: existing.id } : {}),
        };
      }

      await this.failPlayerAndRequeue(roomId, player);
    } catch (recoveryErr) {
      this.logger.error(
        `Error during player-add recovery for user ${player.userId}`,
        recoveryErr,
      );
      await this.failPlayerAndRequeue(roomId, player);
    }
    return null;
  }

  private async autoFillBotsForRoom(
    roomId: string,
    roomCode: string,
    successfulPlayers: MatchmakingTicket[],
  ): Promise<void> {
    if (
      !MATCHMAKING_CONFIG.AUTO_FILL_BOTS ||
      successfulPlayers.length >= MATCHMAKING_CONFIG.TARGET_PLAYERS_PER_MATCH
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
      const addResults = await Promise.all(
        bots.map((bot) => this.addBotToRoom(roomId, bot.id, bot.username)),
      );
      const releasableBotIds = bots
        .filter((_, index) => addResults[index] === "SAFE_TO_RELEASE")
        .map((bot) => bot.id);
      if (releasableBotIds.length > 0) {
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
      await this.releaseRoomBotReservationsSafely(roomId);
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
  ): Promise<"ADDED" | "SAFE_TO_RELEASE" | "KEEP_RESERVATION"> {
    let roomPlayerCreated = false;
    try {
      await this.prisma.roomPlayer.create({
        data: {
          roomId,
          userId: botId,
        },
      });
      roomPlayerCreated = true;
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
  ): Promise<boolean> {
    if (typeof server.in !== "function") {
      return true;
    }

    const roomChannel = getRoomChannel(roomId);
    try {
      // Socket.IO v4 types `socketsJoin` as `void`, while some adapters/test mocks
      // return a Promise; wrapping in `Promise.resolve` handles both safely.
      await Promise.all(
        successfulPlayers.map(async (player) => {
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
          await Promise.resolve(
            server.in(player.socketId).socketsJoin(roomChannel),
          );
        }),
      );
      await this.confirmRoomSocketMembership(
        server,
        roomChannel,
        successfulPlayers.map((player) => player.socketId),
      );
      return true;
    } catch (joinErr) {
      this.logger.error(`Failed to join sockets to room ${roomId}`, joinErr);
      await this.rollbackMatchedRoom(
        roomId,
        successfulPlayers,
        "after socket join failure",
      );
      return false;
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
  ): Promise<{ id: string } | null> {
    let match: { id: string } | null = null;
    try {
      match = await this.gameLoopService.forceStartRoomMatch(roomId, server);
    } catch (launchErr) {
      this.logger.error(
        `Failed to forceStartRoomMatch for matched room ${roomId}`,
        launchErr,
      );
    }

    if (!match) {
      await this.rollbackMatchedRoom(
        roomId,
        successfulPlayers,
        "after match start failure",
      );
      return null;
    }

    return match;
  }

  private async rollbackMatchedRoom(
    roomId: string,
    players: MatchmakingTicket[],
    reason: string,
  ): Promise<void> {
    await Promise.all(
      players.map((player) => this.failPlayerAndRequeue(roomId, player)),
    );
    let roomClosed = false;
    try {
      await this.roomService.updateRoomStatus(roomId, RoomStatus.FINISHED);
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
  ): void {
    for (const player of successfulPlayers) {
      const payload: MatchmakingMatchedPayload = {
        roomId: room.id,
        roomCode: room.code,
        matchId,
        queueAttemptId: player.ticketId,
      };
      server.to(player.socketId).emit(ServerEvent.MATCHMAKING_MATCHED, payload);
    }

    this.logger.log(
      `Match formed for room ${room.code} with ${successfulPlayers.length} real players (matchId=${matchId}). Starting match loop...`,
    );
  }

  private async failPlayerAndRequeue(
    roomId: string,
    player: MatchmakingTicket,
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

      try {
        await this.queueStore.addTicket(player);
        requeued = true;
      } catch (reErr) {
        this.logger.warn(
          `Failed to re-enqueue ticket for user ${player.userId}`,
          reErr,
        );
        if (
          isMatchmakingResetError(reErr) ||
          (await this.isResetInProgressSafe())
        ) {
          this.notifyQueueCanceled([player.socketId]);
        }
      }
    } catch (cleanupErr) {
      this.logger.warn(
        `Failed to clean up room player state for user ${player.userId} before requeue`,
        cleanupErr,
      );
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

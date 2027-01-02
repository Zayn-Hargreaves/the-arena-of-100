import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from "@nestjs/common";
import { Server } from "socket.io";
import { RoomService } from "../room/room.service";
import { RedisService } from "../redis/redis.service";
import { ClusterService } from "../cluster/cluster.service";
import { LobbyCountdownService } from "./lobby-countdown.service";
import { MatchOwnershipService } from "./match-ownership.service";
import {
  MatchCommandService,
  makeCommandEnvelope,
} from "./match-command.service";
import {
  BOT_GUEST_ID_PREFIX,
  ServerEvent,
  RoomStatus,
  type RoomPlayerLeftPayload,
} from "@arena/shared";
import {
  GameLoopService,
  MatchDisbandDeferredError,
  type FinishResult,
} from "./game-loop.service";
import { emitMatchPlayerLeft } from "./game-loop.events";
import { emitRoomStatusUpdated } from "./game-loop.helpers";

// B5 presence-leader election: exactly one node sweeps. Fenced with an INCR
// token `${nodeId}:${fence}` (never bare nodeId) so a demoted leader that
// re-acquires later gets a strictly greater token and its stale-epoch mutations
// fail the per-mutation CAS. TTL 15s, interval 5s → renew 3× before expiry.
const LEADER_KEY = "presence:leader";
const LEADER_FENCE_KEY = "presence:leader:fence";
const LEADER_TTL_SEC = 15;

// A room this young hasn't had a fair chance to establish presence yet:
// under a burst of concurrent connections, a just-created room's host can
// still be queued behind hundreds of other AUTHENTICATE/JOIN_ROOM calls
// when the first sweep tick after room creation fires. Without this grace
// window the sweep judges the host "stale" (no presence key set yet) and
// disbands the room before it ever had a socket connected — observed at
// 400 concurrent connections across 4 rooms, where a host's own
// AUTHENTICATE hadn't reached the server 3s after room creation.
const ROOM_SWEEP_GRACE_PERIOD_MS = 30_000;

// A private room's host being "stale" on ONE sweep tick doesn't mean the
// host is gone: a real client's Socket.IO connection retries indefinitely
// (default reconnection: true, 1-5s backoff) and covers exactly this kind
// of transient blip — a dropped connection, a failed initial handshake
// under a burst of concurrent connections, a brief network hiccup. Load
// testing at 8 concurrent 100-seat rooms (800 sockets) showed this isn't
// rare enough to ignore at scale: individual connections occasionally
// never reach the server on the first attempt, and disbanding on a single
// missed tick evicts every other player in the room over what a real
// client would have self-healed from within the next 5-10s. Requiring two
// CONSECUTIVE stale ticks (~10s total, still well inside the 40s presence
// TTL a genuinely-gone host would need to clear anyway) keeps the
// original protection against an actually-abandoned room while giving a
// reconnecting host one more cycle to prove it's still there.
const HOST_STALE_CONSECUTIVE_SWEEPS = 2;
const SWEEP_PAGE_SIZE = 200;
const SWEEP_CHECK_CONCURRENCY = 10;

@Injectable()
export class PresenceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PresenceService.name);
  private sweepInterval?: NodeJS.Timeout;
  private server?: Server;
  private isSweeping = false;
  // B5: the leadership token `${nodeId}:${fence}` this node last acquired. Used
  // to renew (stay leader) and as the per-mutation fence CAS value.
  private leaderToken?: string;
  // roomId -> consecutive sweep ticks where the tracked host has been stale.
  // Scoped by hostId so a host transfer grants the new host a full grace window;
  // reset to absent whenever the host is seen present again.
  private readonly hostStaleStrikes = new Map<
    string,
    { hostId: string; strikes: number }
  >();

  constructor(
    private readonly roomService: RoomService,
    private readonly lobbyCountdownService: LobbyCountdownService,
    private readonly gameLoopService: GameLoopService,
    // B5: leader election + owner-routing of IN_GAME disconnects.
    private readonly redis: RedisService,
    private readonly cluster: ClusterService,
    private readonly ownership: MatchOwnershipService,
    private readonly matchCommand: MatchCommandService,
  ) {}

  setServer(server: Server) {
    this.server = server;
  }

  onModuleInit() {
    this.sweepInterval = setInterval(async () => {
      if (this.isSweeping) return;
      this.isSweeping = true;
      try {
        // B5: exactly one node sweeps. Elect/renew leadership; non-leaders skip.
        const token = await this.acquireOrRenewLeadership();
        if (!token) return;
        await this.sweep(token);
      } catch (error) {
        this.logger.error(
          `Error during presence sweep: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
      } finally {
        this.isSweeping = false;
      }
    }, 5000);
  }

  /**
   * Acquire or renew presence leadership. Renews the remembered token first
   * (staying leader extends the TTL); on failure, mints a NEW monotonic fence
   * (INCR) and tries a fresh acquire. Returns the held token, or null for a
   * non-leader (which skips the sweep). The fence — not a bare nodeId — means a
   * demoted leader that re-acquires later holds a strictly greater token, so its
   * stale-epoch mutations fail the per-mutation CAS even if INSTANCE_ID was reused.
   */
  private async acquireOrRenewLeadership(): Promise<string | null> {
    if (this.leaderToken) {
      // Reuse stillLeader (CAS renew + clear token on failure) instead of
      // duplicating renewLease + leaderToken clear inline.
      const held = await this.stillLeader(this.leaderToken);
      if (held) return this.leaderToken;
    }
    const fence = await this.redis.incr(LEADER_FENCE_KEY);
    const token = `${this.cluster.nodeId}:${fence}`;
    const acquired = await this.redis.acquireLease(
      LEADER_KEY,
      token,
      LEADER_TTL_SEC,
    );
    this.leaderToken = acquired ? token : undefined;
    return acquired ? token : null;
  }

  /**
   * Per-mutation fence: re-check (via a CAS renew) that `presence:leader` still
   * equals our full token before mutating a room. A sweep can outlast the lease
   * TTL, so the tick-start election is not enough — leadership can be lost
   * mid-sweep. Returns false (and clears our token) the moment we are no longer
   * the current leader, so the caller aborts the rest of the sweep.
   */
  private async stillLeader(token: string): Promise<boolean> {
    const held = await this.redis.renewLease(LEADER_KEY, token, LEADER_TTL_SEC);
    if (!held) this.leaderToken = undefined;
    return held;
  }

  onModuleDestroy() {
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval);
    }
  }

  async updatePresence(roomId: string, userId: string) {
    await this.roomService.updatePresence(roomId, userId);
  }

  async clearPresence(roomId: string, userId: string) {
    await this.roomService.clearPresence(roomId, userId);
  }

  async isPresent(roomId: string, userId: string): Promise<boolean> {
    return await this.roomService.checkPresence(roomId, userId);
  }

  async arePresent(
    roomId: string,
    userIds: string[],
  ): Promise<Map<string, boolean>> {
    return this.roomService.checkPresenceBatch(roomId, userIds);
  }

  /**
   * B5: an IN_GAME stale player mutates a match state machine, so it must run on
   * the match OWNER (single writer), not necessarily the sweeping leader.
   *   - owner → apply directly (leader is also owner).
   *   - non-owner → durably forward a `player_disconnect` command; the owner's
   *     consumer applies it. The envelope carries ONLY userId — the owner
   *     resolves roomId from authoritative state, so a stale leader cannot
   *     inject a wrong room.
   */
  private async routeInGameDisconnect(
    matchId: string,
    userId: string,
  ): Promise<void> {
    if (this.ownership.isOwner(matchId)) {
      await this.gameLoopService.handlePlayerDisconnect(
        matchId,
        userId,
        this.server!,
      );
      return;
    }
    await this.matchCommand.forward(
      makeCommandEnvelope({
        matchId,
        emittedByNodeId: this.cluster.nodeId,
        body: { type: "player_disconnect", userId },
      }),
    );
  }

  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    retries = 3,
    delay = 50,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (retries <= 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return this.executeWithRetry(fn, retries - 1, delay);
    }
  }

  private cleanupObsoleteHostStrikes(
    activeRooms: Array<{ id: string; hostId?: string }>,
  ): void {
    // Drop strike counters for rooms that are no longer active (finished,
    // already disbanded, etc.) or whose host changed so this map can't grow
    // unbounded or carry over strikes to a new host.
    const activeHostByRoom = new Map(
      activeRooms.map((room) => [room.id, room.hostId]),
    );
    for (const [roomId, entry] of this.hostStaleStrikes.entries()) {
      if (!activeHostByRoom.has(roomId)) {
        this.hostStaleStrikes.delete(roomId);
        continue;
      }
      const currentHostId = activeHostByRoom.get(roomId);
      if (currentHostId !== undefined && currentHostId !== entry.hostId) {
        this.hostStaleStrikes.delete(roomId);
      }
    }
  }

  private async getRoomStalePlayers(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
  ): Promise<{ stalePlayerIds: string[]; isHostStale: boolean }> {
    // Exclude bot players from presence sweep: bots are simulated on-server and do not maintain socket heartbeats.
    // Keep the legacy guestId prefix fallback while rolling deploys may still create rows with isBot=false.
    const humanPlayers = room.players.filter(
      (rp: {
        user?: { isBot?: boolean | null; guestId?: string | null } | null;
      }) =>
        !rp.user?.isBot && !rp.user?.guestId?.startsWith(BOT_GUEST_ID_PREFIX),
    );

    // Batch-check all human players' presence in a single Redis MGET instead
    // of N+1 EXISTS calls per room.
    const humanPlayerIds = humanPlayers.map((rp) => rp.userId);
    const presenceMap =
      humanPlayerIds.length > 0
        ? await this.roomService.checkPresenceBatch(room.id, humanPlayerIds)
        : new Map<string, boolean>();

    const stalePlayerIds: string[] = [];
    let isHostStale = false;
    for (const rp of humanPlayers) {
      if (!(presenceMap.get(rp.userId) ?? false)) {
        stalePlayerIds.push(rp.userId);
        if (rp.userId === room.hostId) {
          isHostStale = true;
        }
      }
    }
    return { stalePlayerIds, isHostStale };
  }

  private async handleHostStalePrivateRoom(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
  ): Promise<void> {
    const previousEntry = this.hostStaleStrikes.get(room.id);
    const previousStrikes =
      previousEntry?.hostId === room.hostId ? previousEntry.strikes : 0;
    const strikes = previousStrikes + 1;
    if (strikes < HOST_STALE_CONSECUTIVE_SWEEPS) {
      this.hostStaleStrikes.set(room.id, { hostId: room.hostId, strikes });
      this.logger.log(
        `Host stale in private room ${room.code} (${strikes}/${HOST_STALE_CONSECUTIVE_SWEEPS} consecutive sweeps); giving the host one more cycle to reconnect before disbanding`,
      );
      return;
    }

    this.hostStaleStrikes.delete(room.id);
    this.logger.log(
      `Host stale in private room ${room.code} for ${HOST_STALE_CONSECUTIVE_SWEEPS} consecutive sweeps, disbanding...`,
    );
    // Mid-match disband must terminate the live match through the
    // state-machine + finishMatch path before membership teardown;
    // disbandRoom alone only clears currentMatchId and would leave
    // an orphan non-FINISHED Match row without audit events.
    // Re-check current host before force-finishing a live match so a host
    // transfer committed after the sweep read cannot terminate the new host's
    // room.
    let finishResult: FinishResult | null = null;
    if (room.currentMatchId) {
      const currentRoom = await this.roomService.getRoom(room.id, {
        skipCache: true,
      });
      if (currentRoom.hostId !== room.hostId) {
        this.logger.log(
          `Skipping host-stale disband for room ${room.code}: host transferred from ${room.hostId} to ${currentRoom.hostId}`,
        );
        return;
      }
      try {
        finishResult = await this.gameLoopService.forceFinishMatchForDisband(
          room.currentMatchId,
          room.id,
          room.hostId,
        );
      } catch (error) {
        if (error instanceof MatchDisbandDeferredError) {
          this.logger.warn(
            `Deferring host-stale disband for room ${room.code} (match ${room.currentMatchId}): ${error.message}`,
          );
          return;
        }
        this.logger.error(
          `forceFinishMatchForDisband failed for match ${room.currentMatchId} during host-stale disband of room ${room.code}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    // Always disband after force-finish attempts (including failures):
    // disbandRoom's safety-net still terminalizes any non-FINISHED match.
    // Pass expectedHostId so a concurrent host transfer under the room row
    // lock aborts the disband instead of tearing down the successor's room.
    const disbandResult = await this.roomService.disbandRoom(room.id, {
      expectedHostId: room.hostId,
    });
    if (disbandResult.disbanded === false) {
      this.logger.log(
        `Skipping host-stale disband events for room ${room.code}: host changed before room lock`,
      );
      return;
    }

    this.emitHostStaleDisbandEvents(
      room,
      finishResult,
      disbandResult.safetyNetMatchIds,
    );
  }

  private emitHostStaleDisbandEvents(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
    finishResult: FinishResult | null,
    safetyNetMatchIds: string[],
  ): void {
    if (finishResult) {
      // Authoritative path: forceFinishMatchForDisband succeeded.
      this.server!.to(`room:${room.id}`).emit(ServerEvent.MATCH_FINISHED, {
        matchId: finishResult.matchId,
        winnerId: finishResult.winnerId,
        totalRounds: finishResult.totalRounds,
        finishedAt: finishResult.finishedAt.getTime(),
      });
    } else if (safetyNetMatchIds.length > 0) {
      // forceFinish was either skipped (null) or threw, but the
      // disbandRoom safety-net terminalized these matches — emit one
      // event per terminalized match so clients leave the match UI.
      // We use the real matchId from the DB transaction; other fields
      // are unknown at this point so we use null / 0 / now.
      for (const matchId of safetyNetMatchIds) {
        this.server!.to(`room:${room.id}`).emit(ServerEvent.MATCH_FINISHED, {
          matchId,
          winnerId: null,
          totalRounds: 0,
          finishedAt: Date.now(),
        });
      }
    }
    // When finishResult is null AND safetyNetMatchIds is empty, no
    // match was terminalized by this sweep (e.g. no currentMatchId,
    // or the in-flight natural finish already broadcast its own
    // MATCH_FINISHED). We must NOT emit a second event.

    const isLobby =
      room.status === RoomStatus.WAITING ||
      room.status === RoomStatus.COUNTDOWN ||
      room.status === RoomStatus.STARTING;
    if (isLobby) {
      this.server!.to(`room:${room.id}`).emit(
        ServerEvent.ROOM_COUNTDOWN_CANCELLED,
        {
          roomId: room.id,
          roomStatus: RoomStatus.WAITING,
          reason: "HOST_STALE",
          cancelledAt: Date.now(),
        },
      );
    } else {
      // Mid-match / finished-shell teardown: report the real post-
      // disband status (FINISHED) instead of a synthetic WAITING lobby.
      emitRoomStatusUpdated(this.server!, {
        roomId: room.id,
        roomStatus: RoomStatus.FINISHED,
        currentMatchId: null,
        updatedAt: Date.now(),
      });
    }
    this.server!.to(`room:${room.id}`).emit(ServerEvent.PLAYER_LEFT, {
      roomId: room.id,
      playerId: room.hostId,
      reason: "HOST_STALE",
    } satisfies RoomPlayerLeftPayload);
  }

  private async handleStaleLobbyPlayers(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
    stalePlayerIds: string[],
  ): Promise<void> {
    try {
      // 1. Invoke the lobby countdown callback before committing removal, with immediate retries
      await this.executeWithRetry(() =>
        this.lobbyCountdownService.handleRoomPlayerLeft(
          room.id,
          this.server!,
          stalePlayerIds,
        ),
      );
      // 2. Commit player removals in a single batch call, with immediate retries
      await this.executeWithRetry(() =>
        this.roomService.removePlayerBatch(room.id, stalePlayerIds),
      );
      // 3. Emit PLAYER_LEFT event for each stale player
      for (const userId of stalePlayerIds) {
        emitMatchPlayerLeft(this.server!, room.id, userId, "STALE");
      }
    } catch (err) {
      this.logger.error(
        `Failed to remove stale players [${stalePlayerIds.join(", ")}] from lobby room ${room.code}:`,
        err,
      );
    }
  }

  private async disconnectSingleInGamePlayer(
    matchId: string,
    userId: string,
    timeoutMs: number,
  ): Promise<void> {
    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(
          new Error(
            `Timeout: handlePlayerDisconnect for player ${userId} exceeded ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
    });

    const disconnectPromise = this.executeWithRetry(() =>
      this.routeInGameDisconnect(matchId, userId),
    );

    try {
      await Promise.race([disconnectPromise, timeoutPromise]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  private async handleStaleInGamePlayers(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
    stalePlayerIds: string[],
  ): Promise<void> {
    if (!room.currentMatchId) return;

    try {
      // Mark each stale player DISCONNECTED in the match state machine
      // WITHOUT deleting their RoomPlayer row. Deleting the row (as the
      // lobby path does via removePlayerBatch) breaks reconnection:
      // syncReconnection -> getUserActiveRooms locates players by their
      // RoomPlayer row, so a deleted row makes the running match
      // unreachable on a fresh socket. Marking DISCONNECTED still covers
      // the anti-cheat needs (evaluateRound skips them, the submitAnswer
      // gate rejects) while leaving reconnect intact for the rest of the
      // match; the row is cleaned up when the match ends. We use
      // handlePlayerDisconnect (reason "DISCONNECTED") rather than
      // handleMatchPlayerLeft (reason "STALE") because a lost presence
      // key is a network drop, not a voluntary leave.
      //
      // FINISHED rooms are intentionally left untouched: they are
      // excluded from getUserActiveRooms (nothing to preserve) and their
      // state machine is already gone.
      const DISCONNECT_TIMEOUT_MS = 3000;
      await stalePlayerIds.reduce<Promise<void>>(async (chain, userId) => {
        await chain;
        try {
          await this.disconnectSingleInGamePlayer(
            room.currentMatchId!,
            userId,
            DISCONNECT_TIMEOUT_MS,
          );
        } catch (err) {
          this.logger.error(
            `Failed to mark stale player ${userId} disconnected in match room ${room.code}:`,
            err,
          );
        }
      }, Promise.resolve());
    } catch (err) {
      this.logger.error(
        `Unexpected error during stale players disconnection sweep in match room ${room.code}:`,
        err,
      );
    }
  }

  private async applyStaleRoomResult(
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number],
    staleResult: { stalePlayerIds: string[]; isHostStale: boolean },
  ): Promise<void> {
    const { stalePlayerIds, isHostStale } = staleResult;

    // The host is confirmed present this tick — any strikes from a prior
    // transient blip no longer apply.
    if (!isHostStale) {
      this.hostStaleStrikes.delete(room.id);
    }

    if (stalePlayerIds.length === 0) return;

    if (room.type === "PRIVATE" && isHostStale) {
      await this.handleHostStalePrivateRoom(room);
      return;
    }

    this.logger.log(
      `Processing stale players in room ${room.code}: ${stalePlayerIds.join(", ")}`,
    );

    const isLobby =
      room.status === RoomStatus.WAITING ||
      room.status === RoomStatus.COUNTDOWN ||
      room.status === RoomStatus.STARTING;

    if (isLobby) {
      await this.handleStaleLobbyPlayers(room, stalePlayerIds);
    } else if (room.status === RoomStatus.IN_GAME && room.currentMatchId) {
      await this.handleStaleInGamePlayers(room, stalePlayerIds);
    }
  }

  private async checkEligibleRoomsBounded(
    eligibleRooms: Awaited<ReturnType<RoomService["getActiveRooms"]>>,
    token: string,
  ): Promise<Array<{
    room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number];
    staleResult: { stalePlayerIds: string[]; isHostStale: boolean };
  }> | null> {
    const results: Array<{
      room: Awaited<ReturnType<RoomService["getActiveRooms"]>>[number];
      staleResult: { stalePlayerIds: string[]; isHostStale: boolean };
    }> = [];
    const chunks: Array<Awaited<ReturnType<RoomService["getActiveRooms"]>>> =
      [];
    for (let i = 0; i < eligibleRooms.length; i += SWEEP_CHECK_CONCURRENCY) {
      chunks.push(eligibleRooms.slice(i, i + SWEEP_CHECK_CONCURRENCY));
    }
    let aborted = false;
    await chunks.reduce<Promise<void>>(async (chain, chunk) => {
      await chain;
      if (aborted) return;
      if (!(await this.stillLeader(token))) {
        this.logger.warn(
          `presence sweep: leadership lost during read phase (token ${token}); aborting sweep`,
        );
        aborted = true;
        return;
      }
      const chunkResults = await Promise.all(
        chunk.map(async (room) => ({
          room,
          staleResult: await this.getRoomStalePlayers(room),
        })),
      );
      results.push(...chunkResults);
    }, Promise.resolve());
    return aborted ? null : results;
  }

  private async sweep(token: string) {
    if (!this.server) return;

    const now = Date.now();
    const seenActiveRooms: Array<{ id: string; hostId?: string }> = [];
    const completed = await this.sweepActiveRoomPages(
      token,
      now,
      seenActiveRooms,
    );

    if (completed) {
      this.cleanupObsoleteHostStrikes(seenActiveRooms);
    }
  }

  private async sweepActiveRoomPages(
    token: string,
    now: number,
    seenActiveRooms: Array<{ id: string; hostId?: string }>,
    cursor?: string,
  ): Promise<boolean> {
    const page = await this.roomService.getActiveRooms({
      limit: SWEEP_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (page.length === 0) {
      return true;
    }

    for (const room of page) {
      seenActiveRooms.push({ id: room.id, hostId: room.hostId });
    }

    const shouldContinue = await this.sweepActiveRoomsSequentially(
      page,
      token,
      now,
    );
    if (!shouldContinue) {
      return false;
    }

    const nextCursor = page[page.length - 1]?.id;
    if (page.length < SWEEP_PAGE_SIZE || !nextCursor || nextCursor === cursor) {
      return true;
    }

    return this.sweepActiveRoomPages(token, now, seenActiveRooms, nextCursor);
  }

  private async sweepActiveRoomsSequentially(
    activeRooms: Awaited<ReturnType<RoomService["getActiveRooms"]>>,
    token: string,
    now: number,
  ): Promise<boolean> {
    const eligibleRooms = activeRooms.filter(
      (room) => now - room.createdAt.getTime() >= ROOM_SWEEP_GRACE_PERIOD_MS,
    );
    if (eligibleRooms.length === 0) {
      return true;
    }

    // Read-only phase: batch presence checks across rooms with bounded concurrency.
    const checkedRooms = await this.checkEligibleRoomsBounded(
      eligibleRooms,
      token,
    );
    if (!checkedRooms) {
      return false;
    }

    // Mutation phase: re-assert leadership before mutating each room so a demoted
    // ex-leader aborts immediately before touching the next room.
    return checkedRooms.reduce<Promise<boolean>>(
      async (shouldContinuePromise, { room, staleResult }) => {
        if (!(await shouldContinuePromise)) {
          return false;
        }

        if (staleResult.stalePlayerIds.length === 0) {
          this.hostStaleStrikes.delete(room.id);
          return true;
        }

        // B5: re-assert leadership as part of each room's mutation window. A sweep
        // can outlast the lease TTL; the moment we are no longer the current
        // leader, abort the rest of the sweep so a demoted ex-leader never
        // disbands rooms / removes players while a new leader is also sweeping.
        if (!(await this.stillLeader(token))) {
          this.logger.warn(
            `presence sweep: leadership lost mid-sweep (token ${token}); aborting before mutating room ${room.code}`,
          );
          return false;
        }

        // Re-check presence right before mutating so players/hosts who
        // reconnected while earlier rooms were being processed are not
        // falsely treated as stale (e.g. disbanding a private room).
        const idsToRecheck =
          room.type === "PRIVATE" && staleResult.isHostStale
            ? Array.from(new Set([...staleResult.stalePlayerIds, room.hostId]))
            : staleResult.stalePlayerIds;
        const freshPresence = await this.roomService.checkPresenceBatch(
          room.id,
          idsToRecheck,
        );
        const freshStalePlayerIds = staleResult.stalePlayerIds.filter(
          (id) => freshPresence.get(id) !== true,
        );
        const freshIsHostStale =
          room.type === "PRIVATE" &&
          staleResult.isHostStale &&
          freshPresence.get(room.hostId) !== true;

        if (freshStalePlayerIds.length === 0) {
          this.hostStaleStrikes.delete(room.id);
          return true;
        }

        if (!(await this.stillLeader(token))) {
          this.logger.warn(
            `presence sweep: leadership lost after presence re-check (token ${token}); aborting before mutating room ${room.code}`,
          );
          return false;
        }

        await this.applyStaleRoomResult(room, {
          stalePlayerIds: freshStalePlayerIds,
          isHostStale: freshIsHostStale,
        });
        return true;
      },
      Promise.resolve(true),
    );
  }
}

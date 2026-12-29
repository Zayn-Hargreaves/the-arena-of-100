// ============================================================
// Matchmaking Service - Core Queue Management & Business Logic
// ============================================================

import { randomUUID } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import {
  MATCHMAKING_RESET_PAUSED_MESSAGE,
  MatchmakingQueueStore,
  type MatchmakingTicket,
} from "./matchmaking-queue.store";
import {
  DEFAULT_ELO,
  ErrorCode,
  MATCHMAKING_CONFIG,
  RoomError,
  type MatchmakingStatusPayload,
} from "@arena/shared";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class MatchmakingService {
  private readonly logger = new Logger(MatchmakingService.name);

  constructor(
    private readonly queueStore: MatchmakingQueueStore,
    private readonly prisma: PrismaService,
  ) {}

  beginSystemReset(token: string): Promise<boolean> {
    return this.queueStore.acquireResetLock(token);
  }

  renewSystemReset(token: string): Promise<boolean> {
    return this.queueStore.renewResetLock(token);
  }

  hasActiveWorkerBatches(): Promise<boolean> {
    return this.queueStore.hasActiveWorkerBatches();
  }

  endSystemReset(token: string): Promise<boolean> {
    return this.queueStore.releaseResetLock(token);
  }

  /**
   * Add a player to the matchmaking queue.
   */
  async joinQueue(
    user: { id: string; username: string; elo?: number },
    socketId: string,
    category?: string,
    queueAttemptId?: string,
  ): Promise<MatchmakingStatusPayload> {
    if (await this.queueStore.isResetInProgress()) {
      throw new RoomError(
        ErrorCode.INTERNAL_ERROR,
        MATCHMAKING_RESET_PAUSED_MESSAGE,
      );
    }

    const joinSeq = await this.queueStore.nextJoinSeq(user.id);

    let playerElo = user.elo;
    if (playerElo === undefined) {
      const dbUser = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: { elo: true },
      });
      playerElo = dbUser?.elo ?? DEFAULT_ELO;
    }

    const existingTicket = await this.queueStore.getTicket(user.id);
    const joinedAt = existingTicket ? existingTicket.joinedAt : Date.now();

    const ticket: MatchmakingTicket = {
      userId: user.id,
      username: user.username,
      elo: playerElo,
      socketId,
      category,
      joinedAt,
      ticketId: queueAttemptId ?? randomUUID(),
      joinSeq,
    };

    const written = await this.queueStore.addTicketIfLatest(ticket);
    if (written) {
      this.logger.log(
        `Player ${user.id} joined matchmaking queue [ELO: ${playerElo}]`,
      );
    }

    const status = await this.getQueueStatus(user.id);
    if (!written && !status.isQueued && status.queueAttemptId === null) {
      return { ...status, queueAttemptId: ticket.ticketId };
    }
    return status;
  }

  /**
   * Remove a player from the matchmaking queue.
   */
  async leaveQueue(userId: string, socketId?: string): Promise<boolean> {
    const removed = await this.queueStore.removeTicket(userId, socketId);
    if (removed) {
      this.logger.log(`Player ${userId} left matchmaking queue`);
    }
    return removed;
  }

  /**
   * Get current queue status for a player.
   */
  async getQueueStatus(userId: string): Promise<MatchmakingStatusPayload> {
    const ticket = await this.queueStore.getTicket(userId);
    const count = await this.queueStore.getQueueCount();

    if (!ticket) {
      return {
        isQueued: false,
        queuedAt: null,
        elapsedSeconds: 0,
        estimatedWaitSeconds: Math.floor(
          MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000,
        ),
        playersInQueue: count,
        queueAttemptId: null,
      };
    }

    const elapsedMs = Math.max(0, Date.now() - ticket.joinedAt);
    const elapsedSeconds = Math.floor(elapsedMs / 1000);

    return {
      isQueued: true,
      queuedAt: ticket.joinedAt,
      elapsedSeconds,
      estimatedWaitSeconds: Math.max(
        5,
        Math.floor(MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000) - elapsedSeconds,
      ),
      playersInQueue: count,
      queueAttemptId: ticket.ticketId,
    };
  }
}

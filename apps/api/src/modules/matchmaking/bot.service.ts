// ============================================================
// Bot Service - AI Opponent Simulation for Matchmaking
// ============================================================

import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import {
  AVATAR_SEEDS,
  MATCHMAKING_CONFIG,
  DEFAULT_ELO,
  BOT_GUEST_ID_PREFIX,
  RoomStatus,
  MatchStatus,
} from "@arena/shared";
import { nanoid } from "nanoid";
import {
  reserveAvailableBots,
  releaseBotReservations,
  releaseRoomBotReservations,
  releaseBotReservationsBestEffort,
} from "./bot-reservation.store";

const BOT_SCAN_BATCH_MIN = 50;
const BOT_SCAN_BATCH_MAX = 200;
const MAX_BOT_SCAN_PAGES = 20;
const MAX_BOT_CREATE_ROUNDS = 3;

export interface BotAnswerSimulation {
  userId: string;
  answer: string;
  responseTimeMs: number;
  submissionId: string;
  clientTimestamp: number;
}

export const BOT_NAME_PREFIXES = [
  "Bot",
  "AI",
  "Neo",
  "Cyber",
  "Pro",
  "Thánh",
  "HọcBá",
  "VôTri",
  "CaoThủ",
  "SiêuNhí",
  "BáĐạo",
  "HiệpSĩ",
  "PhùThủy",
  "ẨnDanh",
  "BấtBại",
] as const;

const BOT_NAME_SUFFIXES = [
  "99",
  "Pro",
  "Vip",
  "X",
  "2026",
  "King",
  "Master",
  "Genius",
  "Chớp",
  "Bão",
  "GàCon",
  "ĐộcCô",
  "CựcBén",
  "Zero",
  "One",
];

type BotUserRecord = Awaited<ReturnType<PrismaService["user"]["create"]>>;

@Injectable()
export class BotService implements OnModuleInit {
  private readonly logger = new Logger(BotService.name);
  private startupBackfillDone = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * One-time idempotent startup backfill for bot rows created with default
   * `isBot = false` by draining older pods during a rolling deploy.
   */
  async onModuleInit(): Promise<void> {
    await this.ensureStartupBackfill();
  }

  private async ensureStartupBackfill(): Promise<void> {
    if (this.startupBackfillDone) return;
    try {
      const result = await this.prisma.user.updateMany({
        where: {
          guestId: { startsWith: BOT_GUEST_ID_PREFIX },
          isBot: false,
        },
        data: { isBot: true },
      });
      this.startupBackfillDone = true;
      if (result.count > 0) {
        this.logger.log(
          `Backfilled isBot=true on ${result.count} legacy bot user(s)`,
        );
      }
    } catch (err) {
      this.logger.warn(
        "Best-effort startup isBot backfill failed; will retry on next call",
        err,
      );
    }
  }

  /**
   * Generates or fetches existing unreserved bot users and atomically reserves
   * them for `reservationId` before returning so concurrent workers/matches
   * cannot select the same bot.
   */
  async ensureBotUsers(
    count: number,
    baseElo = DEFAULT_ELO,
    reservationId?: string,
  ): Promise<BotUserRecord[]> {
    if (count <= 0) return [];
    await this.ensureStartupBackfill();

    const ownerId = reservationId ?? `bot_res_${nanoid(12)}`;
    const reservedBots: BotUserRecord[] = [];

    try {
      await this.reserveExistingBots(count, ownerId, reservedBots);
      await this.createAndReserveBots(count, baseElo, ownerId, reservedBots);
      return reservedBots.slice(0, count);
    } catch (err) {
      await releaseBotReservationsBestEffort(
        this.redis,
        reservedBots.map((bot) => bot.id),
        ownerId,
        this.logger,
      );
      throw err;
    }
  }

  async releaseBotReservations(
    botIds: string[],
    reservationId: string,
  ): Promise<number> {
    return releaseBotReservations(this.redis, botIds, reservationId);
  }

  async releaseRoomBotReservations(roomId: string): Promise<number> {
    return releaseRoomBotReservations(this.redis, roomId);
  }

  private async reserveExistingBots(
    targetCount: number,
    ownerId: string,
    reservedBots: BotUserRecord[],
  ): Promise<void> {
    let lastId: string | undefined;

    for (
      let page = 0;
      page < MAX_BOT_SCAN_PAGES && reservedBots.length < targetCount;
      page++
    ) {
      const remaining = targetCount - reservedBots.length;
      const take = Math.min(
        Math.max(remaining * 2, BOT_SCAN_BATCH_MIN),
        BOT_SCAN_BATCH_MAX,
      );

      const batch = await this.fetchCandidateBots(take, lastId);
      if (batch.length === 0) break;

      const eligibleIds = await this.reserveEligibleBatch(
        batch,
        ownerId,
        remaining,
      );
      reservedBots.push(...batch.filter((bot) => eligibleIds.has(bot.id)));

      const nextLastId = batch.at(-1)?.id;
      if (batch.length < take || !nextLastId || nextLastId === lastId) {
        break;
      }
      lastId = nextLastId;
    }
  }

  private fetchCandidateBots(
    take: number,
    lastId?: string,
  ): Promise<BotUserRecord[]> {
    return this.prisma.user.findMany({
      where: {
        // Include legacy guestId-prefixed rows so bots created with isBot=false
        // by draining older pods during a rolling deploy remain reusable.
        OR: [{ isBot: true }, { guestId: { startsWith: BOT_GUEST_ID_PREFIX } }],
        roomPlayers: {
          none: {
            room: { status: { not: RoomStatus.FINISHED } },
          },
        },
        matchPlayers: {
          none: {
            match: { status: { not: MatchStatus.FINISHED } },
          },
        },
        ...(lastId ? { id: { gt: lastId } } : {}),
      },
      orderBy: { id: "asc" },
      take,
    });
  }

  private async reserveEligibleBatch(
    batch: BotUserRecord[],
    ownerId: string,
    remaining: number,
  ): Promise<Set<string>> {
    const reservedIds = await reserveAvailableBots(
      this.redis,
      batch.map((bot) => bot.id),
      ownerId,
      remaining,
    );
    if (reservedIds.length === 0) return new Set();

    const activeRoomPlayers = await this.findActiveRoomPlayersOrRelease(
      reservedIds,
      ownerId,
    );
    const busyBotIds = activeRoomPlayers.map((rp) => rp.userId);
    if (busyBotIds.length > 0) {
      await releaseBotReservationsBestEffort(
        this.redis,
        busyBotIds,
        ownerId,
        this.logger,
      );
    }

    const busySet = new Set(busyBotIds);
    const eligibleIds = new Set(reservedIds.filter((id) => !busySet.has(id)));
    const legacyBotIds = batch
      .filter((bot) => eligibleIds.has(bot.id) && !bot.isBot)
      .map((bot) => bot.id);
    if (legacyBotIds.length > 0) {
      const reconciled = await this.reconcileLegacyBotFlags(legacyBotIds);
      if (!reconciled) {
        await releaseBotReservationsBestEffort(
          this.redis,
          legacyBotIds,
          ownerId,
          this.logger,
        );
        for (const id of legacyBotIds) {
          eligibleIds.delete(id);
        }
      }
    }
    return eligibleIds;
  }

  private async reconcileLegacyBotFlags(botIds: string[]): Promise<boolean> {
    try {
      await this.prisma.user.updateMany({
        where: {
          id: { in: botIds },
          isBot: false,
        },
        data: { isBot: true },
      });
      return true;
    } catch (err) {
      this.logger.warn(
        `Best-effort isBot reconciliation failed for ${botIds.length} legacy bot user(s)`,
        err,
      );
      return false;
    }
  }

  private async findActiveRoomPlayersOrRelease(
    reservedIds: string[],
    ownerId: string,
  ): Promise<Array<{ userId: string }>> {
    try {
      // Re-check DB after acquiring Redis reservations so bots that joined
      // an active room concurrently (or via a stale lease) are never
      // assigned to another room.
      return await this.prisma.roomPlayer.findMany({
        where: {
          userId: { in: reservedIds },
          room: { status: { not: RoomStatus.FINISHED } },
        },
        select: { userId: true },
      });
    } catch (err) {
      await releaseBotReservationsBestEffort(
        this.redis,
        reservedIds,
        ownerId,
        this.logger,
      );
      throw err;
    }
  }

  private async createAndReserveBots(
    targetCount: number,
    baseElo: number,
    ownerId: string,
    reservedBots: BotUserRecord[],
  ): Promise<void> {
    for (
      let round = 0;
      round < MAX_BOT_CREATE_ROUNDS && reservedBots.length < targetCount;
      round++
    ) {
      const needed = targetCount - reservedBots.length;
      const createdBots = (
        await Promise.all(
          Array.from({ length: needed }, () =>
            this.createBotUserWithRetry(baseElo),
          ),
        )
      ).filter((bot): bot is BotUserRecord => bot !== null);

      if (createdBots.length === 0) break;

      const reservedIds = new Set(
        await reserveAvailableBots(
          this.redis,
          createdBots.map((bot) => bot.id),
          ownerId,
          needed,
        ),
      );

      let addedCount = 0;
      for (const bot of createdBots) {
        if (reservedIds.has(bot.id)) {
          reservedBots.push(bot);
          addedCount++;
        }
      }

      if (addedCount === 0) break;
    }
  }

  private async createBotUserWithRetry(baseElo: number) {
    const prefix =
      BOT_NAME_PREFIXES[Math.floor(Math.random() * BOT_NAME_PREFIXES.length)];
    const suffix =
      BOT_NAME_SUFFIXES[Math.floor(Math.random() * BOT_NAME_SUFFIXES.length)];
    const guestId = `${BOT_GUEST_ID_PREFIX}${nanoid(12)}`;
    const avatar =
      AVATAR_SEEDS[Math.floor(Math.random() * AVATAR_SEEDS.length)];

    // Vary bot ELO around baseElo ± 100
    const eloVariance = Math.floor(Math.random() * 200) - 100;
    const botElo = Math.max(800, baseElo + eloVariance);
    const initialUsername = `${prefix}_${suffix}_${Math.floor(Math.random() * 900) + 100}`;

    return this.attemptCreateBotUser(
      { prefix, suffix, guestId, avatar, elo: botElo },
      initialUsername,
      1,
    );
  }

  private async attemptCreateBotUser(
    seed: {
      prefix: string;
      suffix: string;
      guestId: string;
      avatar: string;
      elo: number;
    },
    username: string,
    attempt: number,
  ): Promise<Awaited<ReturnType<PrismaService["user"]["create"]>> | null> {
    try {
      return await this.prisma.user.create({
        data: {
          username,
          // Keep bot_ prefix alongside isBot=true for rolling-deploy compatibility with older pods
          guestId: seed.guestId,
          isBot: true,
          avatar: seed.avatar,
          elo: seed.elo,
        },
      });
    } catch (err) {
      if (!isUsernameUniqueViolation(err)) {
        throw err;
      }
      if (attempt >= 3) {
        this.logger.warn(
          `Failed to create bot user ${username} after ${attempt} attempts`,
          err,
        );
        return null;
      }
      const retryUsername = `${seed.prefix}_${seed.suffix}_${Math.floor(Math.random() * 9000) + 1000}`;
      return this.attemptCreateBotUser(seed, retryUsername, attempt + 1);
    }
  }

  /**
   * Simulates answer submissions for bot players for a given round.
   */
  simulateBotAnswers(
    question: BotQuestionInput,
    botUserIds: string[],
  ): BotAnswerSimulation[] {
    return simulateBotAnswers(question, botUserIds);
  }

  static readonly simulateBotAnswers = simulateBotAnswers;
}

function isUsernameUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const prismaErr = err as { code?: string; meta?: { target?: unknown } };
  if (prismaErr.code !== "P2002") return false;
  const target = prismaErr.meta?.target;
  if (Array.isArray(target)) return target.includes("username");
  return typeof target === "string" && target.includes("username");
}

export type BotQuestionInput = {
  id: string;
  options: string[];
  difficulty?: string;
} & (
  | { answer: string; correctAnswer?: string }
  | { correctAnswer: string; answer?: string }
);

export function simulateBotAnswers(
  question: BotQuestionInput,
  botUserIds: string[],
): BotAnswerSimulation[] {
  const correctAnswer = question.correctAnswer || question.answer;
  if (!correctAnswer) {
    throw new Error(
      "simulateBotAnswers requires question to have a non-empty 'correctAnswer' or 'answer'",
    );
  }

  const now = Date.now();
  const simulations: BotAnswerSimulation[] = [];

  // Probability of choosing the correct answer based on difficulty
  let correctProbability = 0.65;
  const diff = question.difficulty?.toUpperCase();
  if (diff === "EASY") correctProbability = 0.85;
  else if (diff === "HARD") correctProbability = 0.45;

  const wrongOptions = question.options.filter((opt) => opt !== correctAnswer);

  for (const userId of botUserIds) {
    const isCorrect = Math.random() < correctProbability;
    let chosenAnswer: string;

    if (isCorrect || wrongOptions.length === 0) {
      chosenAnswer = correctAnswer;
    } else {
      chosenAnswer =
        wrongOptions[Math.floor(Math.random() * wrongOptions.length)] ||
        correctAnswer;
    }

    // Random delay between MIN and MAX
    const minDelay = MATCHMAKING_CONFIG.MIN_BOT_ANSWER_DELAY_MS;
    const maxDelay = MATCHMAKING_CONFIG.MAX_BOT_ANSWER_DELAY_MS;
    const responseTimeMs = Math.floor(
      minDelay + Math.random() * (maxDelay - minDelay),
    );

    simulations.push({
      userId,
      answer: chosenAnswer,
      responseTimeMs,
      submissionId: `bot_sub_${nanoid(10)}`,
      clientTimestamp: now + responseTimeMs,
    });
  }

  return simulations;
}

import { describe, it, expect, vi, beforeEach } from "vitest";
import { BotService } from "./bot.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { RedisService } from "../redis/redis.service";
import {
  MATCHMAKING_CONFIG,
  BOT_GUEST_ID_PREFIX,
  RoomStatus,
  MatchStatus,
} from "@arena/shared";
import {
  BOT_RESERVATION_PREFIX,
  ROOM_BOT_RESERVATIONS_PREFIX,
  botReservationKey,
  roomBotReservationsKey,
} from "./bot-reservation.store";

function createInMemoryReservationRedis() {
  const reservations = new Map<string, string>();
  const roomSets = new Map<string, Set<string>>();

  const evalFn = vi.fn(
    async (script: string, keys: string[], args: string[]) => {
      if (script.includes("'NX'")) {
        const roomKey = keys[0];
        const reservationId = args[0];
        const needed = Number(args[2]);
        const reserved: string[] = [];

        for (let i = 1; i < keys.length && reserved.length < needed; i++) {
          const botKey = keys[i];
          const botId = args[i + 2];
          if (!reservations.has(botKey)) {
            reservations.set(botKey, reservationId);
            let set = roomSets.get(roomKey);
            if (!set) {
              set = new Set();
              roomSets.set(roomKey, set);
            }
            set.add(botId);
            reserved.push(botId);
          }
        }
        return reserved;
      }

      // Release script
      const roomKey = keys[0];
      const reservationId = args[0];
      let released = 0;
      for (let i = 1; i < keys.length; i++) {
        const botKey = keys[i];
        const botId = args[i];
        if (reservations.get(botKey) === reservationId) {
          reservations.delete(botKey);
          released++;
        }
        roomSets.get(roomKey)?.delete(botId);
      }
      if (roomSets.get(roomKey)?.size === 0) {
        roomSets.delete(roomKey);
      }
      return released;
    },
  );

  const smembersFn = vi.fn(async (key: string) => {
    return Array.from(roomSets.get(key) ?? []);
  });

  return {
    reservations,
    roomSets,
    redis: {
      eval: evalFn,
      smembers: smembersFn,
    } as unknown as RedisService,
  };
}

describe("BotService", () => {
  let service: BotService;
  let mockPrisma: any;
  let redisState: ReturnType<typeof createInMemoryReservationRedis>;
  let createdSeq: number;

  beforeEach(() => {
    createdSeq = 0;
    redisState = createInMemoryReservationRedis();

    mockPrisma = {
      user: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "b1",
            username: "Bot_1",
            guestId: `${BOT_GUEST_ID_PREFIX}1`,
            isBot: true,
            elo: 1200,
          },
        ]),
        create: vi.fn().mockImplementation(async ({ data }) => ({
          id: `${BOT_GUEST_ID_PREFIX}created_${++createdSeq}`,
          ...data,
        })),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      roomPlayer: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    service = new BotService(
      mockPrisma as unknown as PrismaService,
      redisState.redis,
    );
  });

  it("fetches existing bots, reserves them, and creates/reserves new ones if needed", async () => {
    const bots = await service.ensureBotUsers(3, 1300, "room_1");
    expect(bots.length).toBe(3);
    expect(mockPrisma.user.findMany).toHaveBeenCalled();
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(2);

    // All 3 returned bots (1 existing + 2 newly created) must be reserved under room_1
    for (const bot of bots) {
      expect(redisState.reservations.get(botReservationKey(bot.id))).toBe(
        "room_1",
      );
    }
    expect(
      redisState.roomSets.get(roomBotReservationsKey("room_1"))?.size,
    ).toBe(3);
  });

  it("queries unreserved bots by isBot + non-finished rooms/matches and dual-writes isBot with guestId prefix", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "b1",
        username: "Bot_1",
        guestId: `${BOT_GUEST_ID_PREFIX}123`,
        isBot: true,
        elo: 1200,
      },
    ]);

    const bots = await service.ensureBotUsers(2, 1200, "room_1");
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
      where: {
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
      },
      orderBy: { id: "asc" },
      take: 50,
    });
    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isBot: true,
          guestId: expect.stringMatching(new RegExp(`^${BOT_GUEST_ID_PREFIX}`)),
        }),
      }),
    );
    expect(bots.every((b) => b.guestId?.startsWith(BOT_GUEST_ID_PREFIX))).toBe(
      true,
    );
  });

  it("reuses and reconciles late-created legacy bots (isBot=false) even after startup backfill succeeds", async () => {
    await service.onModuleInit();
    mockPrisma.user.updateMany.mockClear();

    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "b-legacy-late",
        username: "Bot_Legacy",
        guestId: `${BOT_GUEST_ID_PREFIX}late`,
        isBot: false,
        elo: 1200,
      },
    ]);

    const bots = await service.ensureBotUsers(1, 1200, "room_legacy");
    expect(bots.map((b) => b.id)).toEqual(["b-legacy-late"]);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["b-legacy-late"] },
        isBot: false,
      },
      data: { isBot: true },
    });
  });

  it("releases and excludes legacy bots when isBot reconciliation updateMany fails", async () => {
    await service.onModuleInit();
    mockPrisma.user.updateMany.mockReset();
    mockPrisma.user.updateMany.mockRejectedValueOnce(
      new Error("db transient error"),
    );

    mockPrisma.user.findMany
      .mockResolvedValueOnce([
        {
          id: "b-legacy-fail",
          username: "Bot_Legacy_Fail",
          guestId: `${BOT_GUEST_ID_PREFIX}fail`,
          isBot: false,
          elo: 1200,
        },
        {
          id: "b-normal-ok",
          username: "Bot_Normal_Ok",
          guestId: `${BOT_GUEST_ID_PREFIX}ok`,
          isBot: true,
          elo: 1200,
        },
      ])
      .mockResolvedValueOnce([]);

    const bots = await service.ensureBotUsers(2, 1200, "room_legacy_fail");
    expect(bots.map((b) => b.id)).toContain("b-normal-ok");
    expect(bots.map((b) => b.id)).not.toContain("b-legacy-fail");
    const reservedKeys = Array.from(redisState.reservations.keys());
    expect(reservedKeys.some((k) => k.includes("b-legacy-fail"))).toBe(false);
    expect(reservedKeys.some((k) => k.includes("b-normal-ok"))).toBe(true);
  });

  it("prevents concurrent callers from selecting the same bot and creates additional bots", async () => {
    const sharedPool = [
      {
        id: "b1",
        username: "Bot_1",
        guestId: `${BOT_GUEST_ID_PREFIX}1`,
        isBot: true,
        elo: 1200,
      },
      {
        id: "b2",
        username: "Bot_2",
        guestId: `${BOT_GUEST_ID_PREFIX}2`,
        isBot: true,
        elo: 1200,
      },
    ];
    mockPrisma.user.findMany.mockResolvedValue(sharedPool);

    const [room1Bots, room2Bots] = await Promise.all([
      service.ensureBotUsers(2, 1200, "room_1"),
      service.ensureBotUsers(2, 1200, "room_2"),
    ]);

    expect(room1Bots).toHaveLength(2);
    expect(room2Bots).toHaveLength(2);

    const room1Ids = new Set(room1Bots.map((b) => b.id));
    const room2Ids = new Set(room2Bots.map((b) => b.id));
    for (const id of room1Ids) {
      expect(room2Ids.has(id)).toBe(false);
    }

    // One caller got the 2 existing bots; the other created 2 new bots
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(2);
    expect(
      redisState.reservations.get(`${BOT_RESERVATION_PREFIX}b1`),
    ).toBeDefined();
    expect(
      redisState.reservations.get(`${BOT_RESERVATION_PREFIX}b2`),
    ).toBeDefined();
  });

  it("scans subsequent cursor pages when initial existing bots are already reserved", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) => ({
      id: `b_${String(idx + 1).padStart(3, "0")}`,
      username: `Bot_${idx + 1}`,
      guestId: `${BOT_GUEST_ID_PREFIX}${idx + 1}`,
      isBot: true,
      elo: 1200,
    }));
    const page2 = [
      {
        id: "b_051",
        username: "Bot_51",
        guestId: `${BOT_GUEST_ID_PREFIX}51`,
        isBot: true,
        elo: 1200,
      },
      {
        id: "b_052",
        username: "Bot_52",
        guestId: `${BOT_GUEST_ID_PREFIX}52`,
        isBot: true,
        elo: 1200,
      },
    ];

    // Pre-reserve all 50 bots from page 1 under another room
    for (const bot of page1) {
      redisState.reservations.set(botReservationKey(bot.id), "other_room");
    }

    mockPrisma.user.findMany
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);

    const bots = await service.ensureBotUsers(2, 1200, "room_2");
    expect(bots.map((b) => b.id)).toEqual(["b_051", "b_052"]);
    expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.user.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          id: { gt: "b_050" },
        }),
      }),
    );
    expect(mockPrisma.user.create).not.toHaveBeenCalled();
  });

  it("releases already-reserved bots if creating additional bots throws", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "b1",
        username: "Bot_1",
        guestId: `${BOT_GUEST_ID_PREFIX}1`,
        isBot: true,
        elo: 1200,
      },
    ]);
    mockPrisma.user.create.mockRejectedValueOnce(new Error("DB write error"));

    await expect(service.ensureBotUsers(2, 1200, "room_err")).rejects.toThrow(
      "DB write error",
    );

    expect(redisState.reservations.has(botReservationKey("b1"))).toBe(false);
    expect(
      redisState.roomSets.has(`${ROOM_BOT_RESERVATIONS_PREFIX}room_err`),
    ).toBe(false);
  });

  it("CAS-releases room bot reservations without disturbing leases owned by other rooms", async () => {
    const bots = await service.ensureBotUsers(1, 1200, "room_1");
    expect(bots).toHaveLength(1);
    expect(redisState.reservations.get(botReservationKey("b1"))).toBe("room_1");

    // Simulate TTL expiry and re-acquisition by room_2
    redisState.reservations.set(botReservationKey("b1"), "room_2");

    const released = await service.releaseRoomBotReservations("room_1");
    expect(released).toBe(0);
    // room_2's reservation must stay intact
    expect(redisState.reservations.get(botReservationKey("b1"))).toBe("room_2");
  });

  it("releases room bot reservations when match finishes", async () => {
    const bots = await service.ensureBotUsers(2, 1200, "room_done");
    expect(bots).toHaveLength(2);

    const released = await service.releaseRoomBotReservations("room_done");
    expect(released).toBe(2);
    for (const bot of bots) {
      expect(redisState.reservations.has(botReservationKey(bot.id))).toBe(
        false,
      );
    }
    expect(redisState.roomSets.has(roomBotReservationsKey("room_done"))).toBe(
      false,
    );
  });

  it("handles username collision by retrying with a different username", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    const p2002UsernameErr = Object.assign(
      new Error("Unique constraint failed on the fields: (`username`)"),
      {
        code: "P2002",
        meta: { target: ["username"] },
      },
    );

    mockPrisma.user.create
      .mockRejectedValueOnce(p2002UsernameErr)
      .mockResolvedValueOnce({
        id: "bot_new",
        username: "Bot_Retry_999",
        guestId: "bot_unique_123",
        elo: 1200,
      });

    const bots = await service.ensureBotUsers(1);
    expect(bots).toHaveLength(1);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(2);

    const firstCallUsername =
      mockPrisma.user.create.mock.calls[0][0].data.username;
    const secondCallUsername =
      mockPrisma.user.create.mock.calls[1][0].data.username;
    expect(firstCallUsername).not.toBe(secondCallUsername);
  });

  it("immediately rethrows non-username collision errors without retrying", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    const p2002OtherErr = Object.assign(
      new Error("Unique constraint failed on guestId"),
      {
        code: "P2002",
        meta: { target: ["guestId"] },
      },
    );
    mockPrisma.user.create.mockRejectedValueOnce(p2002OtherErr);

    await expect(service.ensureBotUsers(1)).rejects.toThrow(p2002OtherErr);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
  });

  it("falls back and returns created bots so far when attempts limit is reached", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    const p2002UsernameErr = Object.assign(
      new Error("Unique constraint failed on username"),
      {
        code: "P2002",
        meta: { target: ["username"] },
      },
    );
    mockPrisma.user.create.mockRejectedValue(p2002UsernameErr);

    const bots = await service.ensureBotUsers(1);
    expect(bots).toEqual([]);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(3);
  });

  it("returns early when count is 0 or negative", async () => {
    const bots = await service.ensureBotUsers(0);
    expect(bots).toEqual([]);
    expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
    expect(redisState.redis.eval).not.toHaveBeenCalled();
  });

  it("excludes and releases bots that already have an active RoomPlayer on post-reservation DB re-check", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "b_busy",
        username: "Bot_Busy",
        guestId: `${BOT_GUEST_ID_PREFIX}busy`,
        isBot: true,
        elo: 1200,
      },
      {
        id: "b_free",
        username: "Bot_Free",
        guestId: `${BOT_GUEST_ID_PREFIX}free`,
        isBot: true,
        elo: 1200,
      },
    ]);
    // Post-reservation check reveals b_busy joined an active room concurrently
    mockPrisma.roomPlayer.findMany.mockResolvedValueOnce([
      { userId: "b_busy" },
    ]);

    const bots = await service.ensureBotUsers(2, 1200, "room_1");

    expect(mockPrisma.roomPlayer.findMany).toHaveBeenCalledWith({
      where: {
        userId: { in: ["b_busy", "b_free"] },
        room: { status: { not: RoomStatus.FINISHED } },
      },
      select: { userId: true },
    });
    expect(bots.map((b) => b.id)).not.toContain("b_busy");
    expect(bots.map((b) => b.id)).toContain("b_free");
    expect(redisState.reservations.has(botReservationKey("b_busy"))).toBe(
      false,
    );
    expect(redisState.reservations.get(botReservationKey("b_free"))).toBe(
      "room_1",
    );
    // 1 newly created bot fills the remaining slot
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
    expect(bots).toHaveLength(2);
  });

  it("simulates bot answers with realistic timings", () => {
    const question = {
      id: "q1",
      answer: "Paris",
      options: ["London", "Paris", "Berlin", "Rome"],
      difficulty: "EASY",
    };

    const botUserIds = ["b1", "b2", "b3", "b4", "b5"];
    const answers = service.simulateBotAnswers(question, botUserIds);

    expect(answers).toHaveLength(5);
    for (const ans of answers) {
      expect(question.options).toContain(ans.answer);
      expect(ans.responseTimeMs).toBeGreaterThanOrEqual(
        MATCHMAKING_CONFIG.MIN_BOT_ANSWER_DELAY_MS,
      );
      expect(ans.responseTimeMs).toBeLessThanOrEqual(
        MATCHMAKING_CONFIG.MAX_BOT_ANSWER_DELAY_MS,
      );
      expect(ans.submissionId).toMatch(/^bot_sub_/);
    }
  });

  it("throws when simulateBotAnswers receives a question missing both answer and correctAnswer", () => {
    const invalidQuestion = {
      id: "q_invalid",
      options: ["A", "B", "C", "D"],
    } as any;

    expect(() =>
      service.simulateBotAnswers(invalidQuestion, ["b1", "b2"]),
    ).toThrow(/simulateBotAnswers requires question to have a non-empty/);
  });

  it("runs an idempotent isBot startup backfill once on onModuleInit", async () => {
    mockPrisma.user.updateMany.mockResolvedValueOnce({ count: 2 });

    await service.onModuleInit();
    await service.onModuleInit();

    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        guestId: { startsWith: BOT_GUEST_ID_PREFIX },
        isBot: false,
      },
      data: { isBot: true },
    });
  });

  it("logs a warning and does not throw when isBot startup backfill fails, then retries on next init", async () => {
    mockPrisma.user.updateMany
      .mockRejectedValueOnce(new Error("db offline"))
      .mockResolvedValueOnce({ count: 1 });

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    await expect(service.onModuleInit()).resolves.toBeUndefined();

    expect(mockPrisma.user.updateMany).toHaveBeenCalledTimes(2);
  });

  it("releases reserved bots and rethrows when post-reservation roomPlayer check fails", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([
      {
        id: "b_check",
        username: "Bot_Check",
        guestId: `${BOT_GUEST_ID_PREFIX}check`,
        isBot: true,
        elo: 1200,
      },
    ]);
    mockPrisma.roomPlayer.findMany.mockRejectedValueOnce(
      new Error("roomPlayer check failed"),
    );

    await expect(service.ensureBotUsers(1, 1200, "room_err")).rejects.toThrow(
      "roomPlayer check failed",
    );
    expect(redisState.reservations.has(botReservationKey("b_check"))).toBe(
      false,
    );
  });

  it("retries bot creation when P2002 meta.target is a string containing username", async () => {
    mockPrisma.user.findMany.mockResolvedValueOnce([]);
    const p2002StringTarget = Object.assign(
      new Error("Unique constraint failed"),
      {
        code: "P2002",
        meta: { target: "User_username_key" },
      },
    );
    mockPrisma.user.create
      .mockRejectedValueOnce(p2002StringTarget)
      .mockResolvedValueOnce({
        id: "b_after_retry",
        username: "Bot_After_Retry",
        guestId: `${BOT_GUEST_ID_PREFIX}retry`,
        isBot: true,
        elo: 1200,
      });

    const bots = await service.ensureBotUsers(1, 1200, "room_str_target");
    expect(bots).toHaveLength(1);
    expect(mockPrisma.user.create).toHaveBeenCalledTimes(2);
  });

  it("supports HARD difficulty and falls back to correctAnswer when wrong option is empty", () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.99);
    try {
      const answers = service.simulateBotAnswers(
        {
          id: "q_hard",
          correctAnswer: "Exact",
          options: ["Exact", ""],
          difficulty: "HARD",
        },
        ["b1"],
      );
      expect(answers[0]?.answer).toBe("Exact");
    } finally {
      randomSpy.mockRestore();
    }
  });

  it("releases explicit bot reservation ids", async () => {
    await service.ensureBotUsers(1, 1200, "room_explicit");
    expect(redisState.reservations.get(botReservationKey("b1"))).toBe(
      "room_explicit",
    );

    const released = await service.releaseBotReservations(
      ["b1"],
      "room_explicit",
    );
    expect(released).toBe(1);
    expect(redisState.reservations.has(botReservationKey("b1"))).toBe(false);
  });
});

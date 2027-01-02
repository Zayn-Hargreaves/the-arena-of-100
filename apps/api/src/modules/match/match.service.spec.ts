import {
  MatchService,
  answerHashKey,
  matchCacheKey,
  matchRoomCacheKey,
  matchGenerationKey,
  INCR_MATCH_GENERATION_SCRIPT,
  DELETE_MATCH_STATE_IF_UNOWNED_SCRIPT,
  MATCH_CACHE_TTL_SEC,
  GENERATION_INVALIDATION_TIMEOUT_MS,
  STATE_MACHINE_CACHE_MAX_SIZE,
  STATE_MACHINE_CACHE_TTL_MS,
  BOOTSTRAP_PIN_TTL_MS,
} from "./match.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { MatchOwnershipService } from "./match-ownership.service";
import { NotFoundException } from "@nestjs/common";
import {
  MatchStatus,
  PlayerStatus,
  ErrorCode,
  MatchEventType,
  type ClassAssignedEvent,
  type CardEffect,
  type CardId,
} from "@arena/shared";
import { MatchStateMachine } from "@arena/game-core";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("MatchService", () => {
  let service: MatchService;
  let prisma: PrismaService;
  let redis: RedisService;
  let matchOwnership: MatchOwnershipService;

  beforeEach(() => {
    prisma = {
      room: { findUnique: vi.fn(), update: vi.fn() },
      match: {
        create: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      matchPlayer: {
        createMany: vi.fn(),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      matchRound: { create: vi.fn(), findUnique: vi.fn() },
      answer: { create: vi.fn(), createMany: vi.fn() },
      question: { findUnique: vi.fn() },
      user: {
        findUnique: vi.fn(),
        findMany: vi.fn().mockResolvedValue([
          { id: "u1", elo: 1200 },
          { id: "u2", elo: 1200 },
        ]),
        update: vi.fn().mockResolvedValue({}),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $executeRaw: vi.fn().mockResolvedValue(1),
      $transaction: vi.fn(async (ops) => {
        // Execute all operations sequentially for test fidelity
        if (Array.isArray(ops)) {
          return Promise.all(ops);
        }
        return ops(prisma);
      }),
    } as unknown as PrismaService;
    redis = {
      set: vi.fn(),
      get: vi.fn(),
      mget: vi
        .fn()
        .mockImplementation(
          async (...keys: string[]): Promise<(string | null)[]> => {
            return keys.map(() => null);
          },
        ),
      del: vi.fn(),
      incr: vi.fn().mockResolvedValue(1),
      eval: vi.fn().mockResolvedValue(1),
      fencedStateSet: vi.fn().mockResolvedValue("APPLIED"),
      fencedAnswerHset: vi.fn().mockResolvedValue("APPLIED"),
      fencedStateDelete: vi.fn().mockResolvedValue(true),
      hgetall: vi.fn().mockResolvedValue({}),
      setIfGenMatches: vi.fn().mockResolvedValue(true),
    } as unknown as RedisService;
    // B2c: default to "not owned by this node" so persistStateMachine takes the
    // BLIND (pre-B2c blind redis.set) path — matching the existing assertions.
    // Individual tests override getOwnershipSnapshot to exercise the fenced CAS.
    matchOwnership = {
      getOwnershipSnapshot: vi.fn().mockReturnValue(undefined),
    } as unknown as MatchOwnershipService;
    service = new MatchService(prisma, redis, matchOwnership);
  });

  describe("createMatch", () => {
    it("creates match with state machine", async () => {
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);

      const result = await service.createMatch("r1");

      expect(result.id).toBe("m1");
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.matchPlayer.createMany).toHaveBeenCalled();
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { currentMatchId: "m1", status: "STARTING" },
        select: { code: true },
      });
      expect(redis.set).toHaveBeenCalled(); // persistStateMachine
    });

    it("throws NotFoundException when room not found", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue(null);
      await expect(service.createMatch("r1")).rejects.toThrow(
        NotFoundException,
      );
    });

    it("succeeds even when Redis persist fails", async () => {
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(redis.set).mockRejectedValue(new Error("Redis down"));

      const result = await service.createMatch("r1");

      expect(result.id).toBe("m1");
    });

    it("throws RoomError when less than 2 players", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r1",
        players: [{ user: { id: "u1", username: "Alice" } }],
      } as any);
      await expect(service.createMatch("r1")).rejects.toMatchObject({
        code: ErrorCode.NOT_ENOUGH_PLAYERS,
      });
    });
  });

  describe("getStateMachine", () => {
    it("returns cached state machine", async () => {
      // First create a match to populate the cache
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r1");

      const sm = await service.getStateMachine("m1");
      expect(sm).toBeDefined();
      expect(sm!.getState().id).toBe("m1");
    });

    it("restores from Redis when not in memory", async () => {
      // Manually craft a valid serialized state machine JSON
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m2",
          roomId: "r2",
          status: MatchStatus.CREATED,
          currentRoundNo: 0,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
            [
              "u2",
              {
                id: "u2",
                name: "B",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1", "u2"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: null,
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);

      const sm = await service.getStateMachine("m2");
      expect(sm).toBeDefined();
      expect(sm!.getState().id).toBe("m2");
    });

    it("returns undefined when not in memory or Redis", async () => {
      vi.mocked(redis.get).mockResolvedValue(null);
      const sm = await service.getStateMachine("nonexistent");
      expect(sm).toBeUndefined();
    });

    it("returns undefined and cleans up via fencedStateDelete on corrupted Redis data when owner", async () => {
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValueOnce({
        leaseValue: "node-a:1",
        fence: 1,
      });
      vi.mocked(redis.get).mockResolvedValue("invalid json{{{");
      const sm = await service.getStateMachine("bad");
      expect(sm).toBeUndefined();
      expect(redis.fencedStateDelete).toHaveBeenCalledWith(
        "match:owner:bad",
        "match:fence:bad",
        "match:state:bad",
        "match:state-revision:bad",
        {
          leaseValue: "node-a:1",
          expectedFence: 1,
          answerHashKey: answerHashKey("bad"),
        },
      );
      expect(redis.del).not.toHaveBeenCalled();
    });

    // L3 coverage: rehydrateCorrectAnswer runs when getStateMachine
    // restores from Redis. The restored state machine's current round
    // has the safe shape (no correctAnswer in the Redis JSON) and
    // must re-attach the answer from the DB so grading works.
    it("rehydrates the correct answer from the DB for an in-flight ACTIVE round", async () => {
      // Build a serialized state with currentRound in ACTIVE status
      // so rehydrateCorrectAnswer actually runs the prisma lookup.
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m-rehydrate",
          roomId: "r-rehydrate",
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 1,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
            [
              "u2",
              {
                id: "u2",
                name: "B",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1", "u2"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: {
          roundNo: 1,
          question: {
            id: "q-rehydrate",
            content: "Q?",
            options: ["A", "B"],
            difficulty: "MEDIUM",
          },
          startedAt: 1000,
          endsAt: 2000,
          status: "ACTIVE",
          answers: [],
        },
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);
      vi.mocked(prisma.question.findUnique).mockResolvedValue({
        correctAnswer: "A",
      } as any);

      const sm = await service.getStateMachine("m-rehydrate");
      expect(sm).toBeDefined();
      // The DB lookup must have run with the question id from
      // the in-flight round.
      expect(prisma.question.findUnique).toHaveBeenCalledWith({
        where: { id: "q-rehydrate" },
        select: { correctAnswer: true },
      });
      // The restored state machine's round now has the correct
      // answer attached (L3 re-attach).
      const restoredRound = sm!.getCurrentRound();
      expect(restoredRound).not.toBeNull();
      // The `correctAnswer` field is omitted from `getCurrentRound()` and
      // exposed exclusively via the server-only `getCorrectAnswer()` accessor.
      const internalAnswer = sm!.getCorrectAnswer();
      expect(internalAnswer).toBe("A");
    });

    it("does not call the DB when the restored round is not ACTIVE", async () => {
      // Build a serialized state with currentRound in COMPLETED
      // status. rehydrateCorrectAnswer must short-circuit and
      // not run the prisma lookup.
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m-skip",
          roomId: "r-skip",
          status: MatchStatus.ROUND_RESULT,
          currentRoundNo: 1,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: {
          roundNo: 1,
          question: {
            id: "q-skip",
            content: "Q?",
            options: ["A", "B"],
            difficulty: "MEDIUM",
          },
          startedAt: 1000,
          endsAt: 2000,
          status: "COMPLETED",
          answers: [],
        },
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);

      const sm = await service.getStateMachine("m-skip");
      expect(sm).toBeDefined();
      expect(prisma.question.findUnique).not.toHaveBeenCalled();
    });

    // L3 coverage: rehydrateCorrectAnswer's other early-returns
    // and failure paths. The "happy" and "round not ACTIVE"
    // tests above cover the common branches. The cases below
    // pin the structural behavior of the rehydrate path so a
    // future refactor can't accidentally regress them.
    it("does not call the DB when the restored state has no current round", async () => {
      // currentRound: null → rehydrateCorrectAnswer's first
      // guard (`if (!round) return;`) short-circuits before any
      // prisma lookup. This covers line 145.
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m-noround",
          roomId: "r-noround",
          status: MatchStatus.ROUND_RESULT,
          currentRoundNo: 0,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: null,
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);

      const sm = await service.getStateMachine("m-noround");
      expect(sm).toBeDefined();
      expect(prisma.question.findUnique).not.toHaveBeenCalled();
    });

    // NOTE: the `if (!questionId) return;` guard inside
    // rehydrateCorrectAnswer (line 148) is unreachable through
    // normal Redis deserialization. The deserializer
    // (`MatchStateMachine.deserialize` at
    // `packages/game-core/src/match-state-machine.ts:665-670`)
    // validates that the question is a non-null object with id,
    // content, and options before constructing the state machine.
    // If the question is missing, deserialize throws and
    // `getStateMachine` catches the error + returns undefined
    // (lines 117-125) before rehydrateCorrectAnswer runs. The
    // `!questionId` guard remains as defense-in-depth for any
    // future code path that constructs a state machine without
    // going through the deserializer, but we don't exercise it
    // here to avoid crafting a state shape the deserializer
    // would reject.

    it("logs an error and degrades gracefully when the question is not found in the DB for an ACTIVE round", async () => {
      // 2c fix (option A): the questionId is in the state machine, but
      // the DB row was deleted (e.g. an admin ran
      // `prisma.question.delete` while the match was in flight).
      // getStateMachine MUST NOT throw — a throw here propagates
      // through every hot path and makes the match permanently
      // unrecoverable. Instead it logs an error and returns a usable
      // state machine with no attached correct answer; the round will
      // grade everyone as wrong and the match still completes.
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m-orphan-q",
          roomId: "r-orphan-q",
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 1,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: {
          roundNo: 1,
          question: {
            id: "q-orphan",
            content: "Q?",
            options: ["A", "B"],
            difficulty: "MEDIUM",
          },
          startedAt: 1000,
          endsAt: 2000,
          status: "ACTIVE",
          answers: [],
        },
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);
      // DB returns null (question row missing).
      vi.mocked(prisma.question.findUnique).mockResolvedValue(null);
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      const sm = await service.getStateMachine("m-orphan-q");

      // The state machine is returned and usable (no throw).
      expect(sm).toBeDefined();
      // No correct answer was attached (the round will grade everyone
      // as wrong, but the match stays recoverable).
      const round = sm!.getCurrentRound();
      expect(
        (round as { correctAnswer?: string } | null)?.correctAnswer,
      ).toBeUndefined();

      // The error message must include the question id and the
      // round no so an operator can correlate.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("q-orphan"),
      );
    });

    it("logs an error and degrades gracefully when the prisma.question lookup itself throws for an ACTIVE round", async () => {
      // 2c fix (option A): the DB lookup for the question row throws
      // (e.g. a transient Prisma error during rehydrate). getStateMachine
      // MUST NOT throw — it logs and degrades so the match stays
      // recoverable; a later getStateMachine call may succeed.
      const serialized = JSON.stringify({
        _stateVersion: 1,
        state: {
          id: "m-db-boom",
          roomId: "r-db-boom",
          status: MatchStatus.ROUND_ACTIVE,
          currentRoundNo: 1,
          totalRounds: 0,
          players: [
            [
              "u1",
              {
                id: "u1",
                name: "A",
                status: PlayerStatus.ACTIVE,
                score: 0,
                totalResponseTimeMs: 0,
                correctAnswers: 0,
                isOnline: true,
              },
            ],
          ],
          survivingPlayerIds: ["u1"],
          eliminatedPlayerIds: [],
          winnerId: null,
          startedAt: 0,
          endedAt: null,
        },
        currentRound: {
          roundNo: 1,
          question: {
            id: "q-boom",
            content: "Q?",
            options: ["A", "B"],
            difficulty: "MEDIUM",
          },
          startedAt: 1000,
          endsAt: 2000,
          status: "ACTIVE",
          answers: [],
        },
        eventLog: [],
      });
      vi.mocked(redis.get).mockResolvedValue(serialized);
      vi.mocked(prisma.question.findUnique).mockRejectedValueOnce(
        new Error("Prisma: connection lost"),
      );
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => {});

      const sm = await service.getStateMachine("m-db-boom");

      // The state machine is returned and usable (no throw).
      expect(sm).toBeDefined();
      const round = sm!.getCurrentRound();
      expect(
        (round as { correctAnswer?: string } | null)?.correctAnswer,
      ).toBeUndefined();

      // The error log must include the question id so the
      // operator can find the bad row.
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("q-boom"),
        expect.any(Error),
      );
    });
  });

  describe("persistStateMachine", () => {
    it("does nothing when machine not found", async () => {
      await service.persistStateMachine("nonexistent");
      expect(redis.set).not.toHaveBeenCalled();
    });
  });

  describe("getMatch", () => {
    it("returns match when found from DB and caches it in Redis", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        status: "FINISHED",
        answers: [
          {
            userId: "u1",
            isCorrect: true,
            responseTimeMs: 100,
            roundId: "r1",
          },
        ],
      } as any);
      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(result.answers).toHaveLength(1);
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).toHaveBeenCalledWith({
        where: { id: "m1" },
        include: {
          players: {
            include: {
              user: { select: { id: true, username: true, avatar: true } },
            },
          },
          rounds: true,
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
      expect(redis.setIfGenMatches).toHaveBeenCalledWith(
        "match:gen:m1",
        matchCacheKey("m1"),
        "0",
        JSON.stringify({
          gen: "0",
          data: {
            id: "m1",
            status: "FINISHED",
            answers: [
              {
                userId: "u1",
                isCorrect: true,
                responseTimeMs: 100,
                roundId: "r1",
              },
            ],
          },
        }),
        5,
      );
    });

    it("strips per-player answers when match is not FINISHED", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m-live",
        status: "ROUND_ACTIVE",
        answers: [
          {
            userId: "u1",
            isCorrect: true,
            responseTimeMs: 50,
            roundId: "r1",
          },
        ],
      } as any);

      const result = await service.getMatch("m-live");

      expect(result.answers).toEqual([]);
      expect(redis.setIfGenMatches).toHaveBeenCalledWith(
        "match:gen:m-live",
        matchCacheKey("m-live"),
        "0",
        JSON.stringify({
          gen: "0",
          data: {
            id: "m-live",
            status: "ROUND_ACTIVE",
            answers: [],
          },
        }),
        5,
      );
    });

    it("returns cached match from Redis on cache hit for ROUND_ACTIVE match, strips answers to empty array, and skips Prisma findUnique", async () => {
      const cachedLiveMatch = {
        id: "m-active",
        roomId: "r1",
        status: "ROUND_ACTIVE",
        players: [],
        rounds: [],
        answers: [
          {
            userId: "u1",
            isCorrect: true,
            responseTimeMs: 50,
            roundId: "r1",
          },
        ],
      };
      vi.mocked(redis.mget).mockResolvedValue([
        JSON.stringify({ gen: "1", data: cachedLiveMatch }),
        "1",
      ]);

      const result = await service.getMatch("m-active");

      expect(result.id).toBe("m-active");
      expect(result.status).toBe("ROUND_ACTIVE");
      expect(result.answers).toEqual([]);
      expect(prisma.match.findUnique).not.toHaveBeenCalled();
    });

    it("returns cached match from Redis on cache hit without calling Prisma", async () => {
      const startedAt = new Date("2026-08-14T09:50:00.000Z");
      const endedAt = new Date("2026-08-14T10:00:00.000Z");
      const cachedMatch = {
        id: "m1",
        roomId: "r1",
        status: "FINISHED",
        winnerId: "u1",
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        players: [],
        rounds: [
          {
            id: "mr1",
            matchId: "m1",
            roundNo: 1,
            questionId: "q1",
            startedAt: startedAt.toISOString(),
            endedAt: endedAt.toISOString(),
          },
        ],
      };
      vi.mocked(redis.mget).mockResolvedValue([
        JSON.stringify({ gen: "0", data: cachedMatch }),
        "0",
      ]);
      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(result.status).toBe("FINISHED");
      expect(result.startedAt).toEqual(startedAt);
      expect(result.endedAt).toEqual(endedAt);
      expect(result.rounds[0]?.startedAt).toEqual(startedAt);
      expect(result.rounds[0]?.endedAt).toEqual(endedAt);
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).not.toHaveBeenCalled();
    });

    it("treats cached payload with generation mismatch as cache miss", async () => {
      vi.mocked(redis.mget).mockResolvedValue([
        JSON.stringify({
          gen: "0",
          data: { id: "m1", status: "STALE" },
        }),
        "1",
      ]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        status: "FINISHED",
        players: [],
        rounds: [],
      } as any);

      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(result.status).toBe("FINISHED");
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).toHaveBeenCalled();
    });

    it("does not overwrite Redis cache if match generation changed after captured generation read", async () => {
      let currentGen = "0";
      let cacheValue: string | null = null;

      vi.mocked(redis.mget).mockImplementation(async () => [
        cacheValue,
        currentGen,
      ]);

      (prisma.match.findUnique as any).mockImplementation(async () => {
        // Generation changes before setIfGenMatches is invoked
        currentGen = "1";
        return {
          id: "m1",
          status: "ROUND_ACTIVE",
          players: [],
          rounds: [],
        };
      });

      vi.mocked(redis.setIfGenMatches).mockImplementation(
        async (_genKey, _cacheKey, expectedGen, value) => {
          if (currentGen === expectedGen) {
            cacheValue = value;
            return true;
          }
          return false;
        },
      );

      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.setIfGenMatches).toHaveBeenCalledWith(
        "match:gen:m1",
        matchCacheKey("m1"),
        "0",
        expect.any(String),
        expect.any(Number),
      );
      expect(cacheValue).toBeNull();
      expect(redis.set).not.toHaveBeenCalledWith(
        matchCacheKey("m1"),
        expect.anything(),
        expect.anything(),
      );
    });

    it("throws NotFoundException when not found", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue(null);
      await expect(service.getMatch("m1")).rejects.toThrow(NotFoundException);
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
    });

    it("skips writing to Redis cache if reading match generation from Redis threw an error", async () => {
      vi.mocked(redis.mget).mockRejectedValue(
        new Error("Redis connection dropped"),
      );
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        status: "FINISHED",
        players: [],
        rounds: [],
      } as any);

      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenCalledWith(
        matchCacheKey("m1"),
        matchGenerationKey("m1"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).toHaveBeenCalled();
      expect(redis.setIfGenMatches).not.toHaveBeenCalled();
    });

    it("bypasses reading cache and skips writing to cache when pending generation invalidation exists for match", async () => {
      (service as any).pendingGenerationInvalidations.add("m1");
      vi.mocked(redis.mget).mockResolvedValue([
        JSON.stringify({
          gen: "0",
          data: { id: "m1", status: "STALE_IN_PROGRESS" },
        }),
        "0",
      ]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        status: "FINISHED",
        players: [],
        rounds: [],
      } as any);

      const result = await service.getMatch("m1");
      expect(result.id).toBe("m1");
      expect(result.status).toBe("FINISHED");
      expect(redis.mget).not.toHaveBeenCalled();
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).toHaveBeenCalled();
      expect(redis.setIfGenMatches).not.toHaveBeenCalled();
    });
  });

  describe("getMatchResults", () => {
    it("maps a finished match into MatchResultDto with server-computed placement and rank", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        status: "FINISHED",
        winnerId: "u2",
        rounds: [
          { id: "r1", roundNo: 1 },
          { id: "r2", roundNo: 2 },
        ],
        answers: [
          {
            userId: "u1",
            roundId: "r1",
            isCorrect: false,
            responseTimeMs: 400,
          },
          { userId: "u2", roundId: "r1", isCorrect: true, responseTimeMs: 300 },
          { userId: "u2", roundId: "r2", isCorrect: true, responseTimeMs: 250 },
        ],
        players: [
          {
            userId: "u1",
            score: 100,
            eloBefore: 1000,
            eloAfter: 985,
            eloDelta: -15,
            user: { id: "u1", username: "Alice", avatar: null },
          },
          {
            userId: "u2",
            score: 250,
            eloBefore: 1000,
            eloAfter: 1020,
            eloDelta: 20,
            user: { id: "u2", username: "Bob", avatar: "prof" },
          },
        ],
      } as any);

      const results = await service.getMatchResults("m1");

      expect(results.winnerId).toBe("u2");
      expect(results.status).toBe("FINISHED");
      expect(results.rounds).toEqual([
        { id: "r1", roundNo: 1 },
        { id: "r2", roundNo: 2 },
      ]);
      expect(results.players).toEqual([
        {
          userId: "u2",
          score: 250,
          rank: 1,
          placement: 1,
          eloBefore: 1000,
          eloAfter: 1020,
          eloDelta: 20,
          user: { id: "u2", username: "Bob", avatar: "prof" },
        },
        {
          userId: "u1",
          score: 100,
          rank: 2,
          placement: 2,
          eloBefore: 1000,
          eloAfter: 985,
          eloDelta: -15,
          user: { id: "u1", username: "Alice", avatar: null },
        },
      ]);
    });

    it("ignores wrong-answer response times when computing ranking tie-breaks", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m-tie-wrong",
        status: "FINISHED",
        winnerId: "u3",
        rounds: [{ id: "r1", roundNo: 1 }],
        answers: [
          {
            userId: "u1",
            roundId: "r1",
            isCorrect: false,
            responseTimeMs: 1000,
          },
          {
            userId: "u2",
            roundId: "r1",
            isCorrect: false,
            responseTimeMs: 100,
          },
          { userId: "u3", roundId: "r1", isCorrect: true, responseTimeMs: 500 },
        ],
        players: [
          {
            userId: "u2",
            score: 0,
            eloBefore: 1000,
            eloAfter: 990,
            eloDelta: -10,
            user: { id: "u2", username: "Bob", avatar: null },
          },
          {
            userId: "u1",
            score: 0,
            eloBefore: 1000,
            eloAfter: 990,
            eloDelta: -10,
            user: { id: "u1", username: "Alice", avatar: null },
          },
          {
            userId: "u3",
            score: 100,
            eloBefore: 1000,
            eloAfter: 1020,
            eloDelta: 20,
            user: { id: "u3", username: "Carol", avatar: null },
          },
        ],
      } as any);

      const results = await service.getMatchResults("m-tie-wrong");

      // u1 and u2 both answered wrong with score 0 -> avgResponseMs stays 0 for both,
      // matching MatchStateMachine.getPlayerScores so tie-break uses userId (u1 before u2).
      expect(results.players.map((p) => p.userId)).toEqual(["u3", "u1", "u2"]);
    });

    it("returns null placement/rank and empty answers when match is not FINISHED", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m-live",
        status: "ROUND_ACTIVE",
        winnerId: null,
        rounds: [{ id: "r1", roundNo: 1 }],
        answers: [
          { userId: "u1", roundId: "r1", isCorrect: true, responseTimeMs: 100 },
        ],
        players: [
          {
            userId: "u1",
            score: 0,
            eloBefore: null,
            eloAfter: null,
            eloDelta: null,
            user: { id: "u1", username: "Alice", avatar: null },
          },
        ],
      } as any);

      const results = await service.getMatchResults("m-live");

      expect(results.winnerId).toBeNull();
      expect(results.answers).toEqual([]);
      expect(results.players[0]).toMatchObject({
        userId: "u1",
        rank: null,
        placement: null,
      });
    });

    it("bypasses a cached non-FINISHED match so results return FINISHED state from DB", async () => {
      const staleCached = {
        gen: "1",
        data: {
          id: "m-stale-res",
          status: "ROUND_ACTIVE",
          winnerId: null,
          rounds: [],
          answers: [],
          players: [
            {
              userId: "u1",
              score: 0,
              eloBefore: null,
              eloAfter: null,
              eloDelta: null,
              user: { id: "u1", username: "Alice", avatar: null },
            },
          ],
        },
      };
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify(staleCached),
        "1",
      ]);
      vi.mocked(prisma.match.findUnique).mockResolvedValueOnce({
        id: "m-stale-res",
        status: "FINISHED",
        winnerId: "u1",
        rounds: [{ id: "r1", roundNo: 1 }],
        answers: [
          { userId: "u1", roundId: "r1", isCorrect: true, responseTimeMs: 120 },
        ],
        players: [
          {
            userId: "u1",
            score: 100,
            eloBefore: 1200,
            eloAfter: 1216,
            eloDelta: 16,
            user: { id: "u1", username: "Alice", avatar: null },
          },
        ],
      } as any);

      const results = await service.getMatchResults("m-stale-res");

      expect(prisma.match.findUnique).toHaveBeenCalledTimes(1);
      expect(results.status).toBe("FINISHED");
      expect(results.winnerId).toBe("u1");
      expect(results.players[0]).toMatchObject({
        userId: "u1",
        rank: 1,
        placement: 1,
      });
    });

    it("ranks timeout eliminations by survival round consistently with ROUND_EVALUATED", async () => {
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m-timeout",
        status: "FINISHED",
        winnerId: "u2",
        // Deliberately unsorted to ensure roundNo ordering is respected.
        rounds: [
          { id: "r2", roundNo: 2 },
          { id: "r1", roundNo: 1 },
        ],
        answers: [
          // u1 answered wrong in round 1 (eliminated round 1)
          {
            userId: "u1",
            roundId: "r1",
            isCorrect: false,
            responseTimeMs: 400,
          },
          // u2 won (correct in rounds 1 & 2)
          { userId: "u2", roundId: "r1", isCorrect: true, responseTimeMs: 300 },
          { userId: "u2", roundId: "r2", isCorrect: true, responseTimeMs: 250 },
          // u3 answered round 1 correctly, then timed out in round 2 (no r2 Answer row)
          { userId: "u3", roundId: "r1", isCorrect: true, responseTimeMs: 500 },
          // u4 timed out in round 1 (no Answer rows at all)
        ],
        players: [
          {
            userId: "u1",
            score: 0,
            eloBefore: 1000,
            eloAfter: 990,
            eloDelta: -10,
            user: { id: "u1", username: "Alice", avatar: null },
          },
          {
            userId: "u2",
            score: 250,
            eloBefore: 1000,
            eloAfter: 1020,
            eloDelta: 20,
            user: { id: "u2", username: "Bob", avatar: null },
          },
          {
            userId: "u3",
            score: 145,
            eloBefore: 1000,
            eloAfter: 1005,
            eloDelta: 5,
            user: { id: "u3", username: "Carol", avatar: null },
          },
          {
            userId: "u4",
            score: 0,
            eloBefore: 1000,
            eloAfter: 985,
            eloDelta: -15,
            user: { id: "u4", username: "Dave", avatar: null },
          },
        ],
      } as any);

      const results = await service.getMatchResults("m-timeout");

      expect(
        results.players.map((p) => ({
          userId: p.userId,
          placement: p.placement,
          rank: p.rank,
        })),
      ).toEqual([
        { userId: "u2", placement: 1, rank: 1 },
        { userId: "u3", placement: 2, rank: 2 },
        { userId: "u1", placement: 3, rank: 3 },
        { userId: "u4", placement: 4, rank: 4 },
      ]);
    });
  });

  describe("getRoomIdByMatchId", () => {
    // L3-style: a hot match lives in `stateMachines` (set by createMatch);
    // the auth-gate caller in match.handler.ts MUST hit the cache to avoid
    // a Prisma round-trip on every answer snapshot request. Falls back to
    // Redis cache, then Prisma only on cache miss (e.g. before the SM is constructed, or
    // after eviction on finishMatch).
    it("returns roomId from the cached state machine without calling Redis or Prisma", async () => {
      const internalMap = (
        service as unknown as {
          stateMachines: Map<string, { getState: () => { roomId: string } }>;
        }
      ).stateMachines;
      internalMap.set("m1", { getState: () => ({ roomId: "r1" }) } as never);

      const roomId = await service.getRoomIdByMatchId("m1");

      expect(roomId).toBe("r1");
      expect(redis.get).not.toHaveBeenCalled();
      expect(prisma.match.findUnique).not.toHaveBeenCalled();
    });

    it("returns roomId from Redis cache on state machine miss without calling Prisma", async () => {
      vi.mocked(redis.get).mockResolvedValue("r-redis");

      const roomId = await service.getRoomIdByMatchId("m-redis");

      expect(roomId).toBe("r-redis");
      expect(prisma.match.findUnique).not.toHaveBeenCalled();
    });

    it("falls back to Prisma on cache miss, caches it in Redis and returns the roomId", async () => {
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-fallback",
      } as never);

      const roomId = await service.getRoomIdByMatchId("m-cold");

      expect(roomId).toBe("r-fallback");
      // The fallback MUST use `select: { roomId: true }` to avoid pulling
      // the full match row on every auth-gate lookup.
      expect(prisma.match.findUnique).toHaveBeenCalledWith({
        where: { id: "m-cold" },
        select: { roomId: true },
      });
      expect(redis.set).toHaveBeenCalledWith(
        "cache:match:room:m-cold",
        "r-fallback",
        5,
      );
    });

    it("returns undefined when both cache and Prisma miss", async () => {
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(prisma.match.findUnique).mockResolvedValue(null);

      const roomId = await service.getRoomIdByMatchId("m-ghost");

      expect(roomId).toBeUndefined();
    });
  });

  describe("getActiveRoomIdByMatchId", () => {
    it("returns undefined and does not cache when DB match is FINISHED", async () => {
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-done",
        status: MatchStatus.FINISHED,
      } as never);

      const roomId = await service.getActiveRoomIdByMatchId("m-done");

      expect(roomId).toBeUndefined();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("ignores stale shared room cache and returns undefined when DB match is FINISHED", async () => {
      vi.mocked(redis.get).mockResolvedValue("r-stale");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-stale",
        status: MatchStatus.FINISHED,
      } as never);

      const roomId = await service.getActiveRoomIdByMatchId("m-stale");

      expect(roomId).toBeUndefined();
      expect(prisma.match.findUnique).toHaveBeenCalledWith({
        where: { id: "m-stale" },
        select: { roomId: true, status: true },
      });
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("returns undefined or roomId from cached state machine without hitting DB when owned", async () => {
      matchOwnership.getOwnershipSnapshot.mockReturnValue({
        fence: 1,
        leaseValue: "node-a:1",
      });
      const smMap = (
        service as unknown as {
          stateMachines: Map<
            string,
            { getState: () => { roomId: string; status: MatchStatus } }
          >;
        }
      ).stateMachines;
      smMap.set("m-sm-done", {
        getState: () => ({ roomId: "r-done", status: MatchStatus.FINISHED }),
      } as never);
      smMap.set("m-sm-live", {
        getState: () => ({
          roomId: "r-live",
          status: MatchStatus.ROUND_ACTIVE,
        }),
      } as never);

      await expect(service.getActiveRoomIdByMatchId("m-sm-done")).resolves.toBe(
        undefined,
      );
      await expect(service.getActiveRoomIdByMatchId("m-sm-live")).resolves.toBe(
        "r-live",
      );
      expect(prisma.match.findUnique).not.toHaveBeenCalled();
    });

    it("ignores stale active cached SM on non-owner node when DB match is FINISHED", async () => {
      matchOwnership.getOwnershipSnapshot.mockReturnValue(undefined);
      const smMap = (
        service as unknown as {
          stateMachines: Map<
            string,
            { getState: () => { roomId: string; status: MatchStatus } }
          >;
        }
      ).stateMachines;
      smMap.set("m-non-owner-stale", {
        getState: () => ({
          roomId: "r-stale-sm",
          status: MatchStatus.ROUND_ACTIVE,
        }),
      } as never);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-stale-sm",
        status: MatchStatus.FINISHED,
      } as never);

      await expect(
        service.getActiveRoomIdByMatchId("m-non-owner-stale"),
      ).resolves.toBe(undefined);
      expect(prisma.match.findUnique).toHaveBeenCalledWith({
        where: { id: "m-non-owner-stale" },
        select: { roomId: true, status: true },
      });
    });

    it("logs a warning and still returns roomId when warming the shared cache fails", async () => {
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-live-cache-fail",
        status: MatchStatus.ROUND_ACTIVE,
      } as never);
      vi.mocked(redis.set).mockRejectedValueOnce(new Error("redis set fail"));
      const warnSpy = vi.spyOn(
        (service as unknown as { logger: { warn: (...a: unknown[]) => void } })
          .logger,
        "warn",
      );

      await expect(
        service.getActiveRoomIdByMatchId("m-live-cache-fail"),
      ).resolves.toBe("r-live-cache-fail");
      expect(warnSpy).toHaveBeenCalledWith(
        "Failed to set match room cache for m-live-cache-fail",
        expect.any(Error),
      );
    });

    it("returns roomId and caches it when DB match is active", async () => {
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        roomId: "r-live",
        status: MatchStatus.ROUND_ACTIVE,
      } as never);

      const roomId = await service.getActiveRoomIdByMatchId("m-live");

      expect(roomId).toBe("r-live");
      expect(redis.set).toHaveBeenCalledWith(
        "cache:match:room:m-live",
        "r-live",
        5,
      );
    });
  });

  describe("getBotPlayerIds", () => {
    it("queries matchPlayer with user.isBot=true and caches the result by matchId", async () => {
      vi.mocked(prisma.matchPlayer.findMany).mockResolvedValueOnce([
        { userId: "bot-1" },
        { userId: "bot-2" },
      ] as never);

      const first = await service.getBotPlayerIds("m-bots");
      const second = await service.getBotPlayerIds("m-bots");

      expect(first).toEqual(new Set(["bot-1", "bot-2"]));
      expect(second).toBe(first);
      expect(prisma.matchPlayer.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.matchPlayer.findMany).toHaveBeenCalledWith({
        where: {
          matchId: "m-bots",
          user: {
            isBot: true,
          },
        },
        select: { userId: true },
      });

      service.evictStateMachine("m-bots");
      vi.mocked(prisma.matchPlayer.findMany).mockResolvedValueOnce([
        { userId: "bot-1" },
      ] as never);
      const afterEvict = await service.getBotPlayerIds("m-bots");
      expect(afterEvict).toEqual(new Set(["bot-1"]));
      expect(prisma.matchPlayer.findMany).toHaveBeenCalledTimes(2);
    });
  });

  describe("finishMatch", () => {
    it("updates match, room, cleans up state machine and Redis", async () => {
      // Create match first to populate stateMachines map
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r1");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);

      await service.finishMatch("m1", "u1", "r1");

      // 1f/2a fix: the finish write is now idempotent — match.updateMany
      // with a `status != FINISHED` filter instead of match.update.
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: "m1", status: { not: MatchStatus.FINISHED } },
        data: {
          status: MatchStatus.FINISHED,
          winnerId: "u1",
          endedAt: expect.any(Date),
        },
      });
      expect(redis.del).toHaveBeenCalledWith("match:state:m1");
      expect(redis.del).toHaveBeenCalledWith(matchCacheKey("m1"));
      expect(redis.del).toHaveBeenCalledWith("cache:match:room:m1");
    });

    it("returns the claimed match and logs a warning when room cache invalidation rejects after commit", async () => {
      const room = {
        id: "r-fin-inv-fail",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-fin-inv-fail",
        roomId: "r-fin-inv-fail",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({
        code: "FINFAIL",
      } as any);
      await service.createMatch("r-fin-inv-fail");

      const committedRow = {
        id: "m-fin-inv-fail",
        roomId: "r-fin-inv-fail",
        status: MatchStatus.FINISHED,
        winnerId: "u1",
      };
      vi.mocked(prisma.match.findUnique).mockResolvedValue(committedRow as any);
      vi.spyOn(
        (service as any).roomCache,
        "invalidateRoomDetails",
      ).mockRejectedValueOnce(new Error("cache down"));
      const warnSpy = vi.spyOn((service as any).logger, "warn");

      const result = await service.finishMatch(
        "m-fin-inv-fail",
        "u1",
        "r-fin-inv-fail",
        false,
        true,
      );

      expect(result).toEqual(committedRow);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to invalidate room cache after finishMatch for room r-fin-inv-fail (match m-fin-inv-fail)",
        ),
        expect.any(Error),
      );
      expect((service as any).stateMachines.has("m-fin-inv-fail")).toBe(false);
    });

    it("invokes onClaimCommitted before post-commit Redis/cache cleanup on winning claim", async () => {
      const room = {
        id: "r-fin-cb",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-fin-cb",
        roomId: "r-fin-cb",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({
        code: "FINCB",
      } as any);
      await service.createMatch("r-fin-cb");

      const committedRow = {
        id: "m-fin-cb",
        roomId: "r-fin-cb",
        status: MatchStatus.FINISHED,
        winnerId: "u1",
        endedAt: new Date(1700000000000),
      };
      vi.mocked(prisma.match.findUnique).mockResolvedValue(committedRow as any);
      const order: string[] = [];
      const baseTransaction = vi
        .mocked(prisma.$transaction)
        .getMockImplementation();
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (ops: any) => {
          const txResult = baseTransaction
            ? await baseTransaction(ops)
            : await ops(prisma);
          order.push("committed");
          return txResult;
        },
      );
      const invalidateSpy = vi
        .spyOn(service, "invalidateMatchGeneration")
        .mockImplementation(async () => {
          order.push("invalidateMatchGeneration");
        });
      const onClaimCommitted = vi.fn(() => {
        order.push("onClaimCommitted");
      });

      const result = await service.finishMatch(
        "m-fin-cb",
        "u1",
        "r-fin-cb",
        false,
        true,
        onClaimCommitted,
      );

      expect(result).toEqual(committedRow);
      expect(onClaimCommitted).toHaveBeenCalledWith(committedRow);
      expect(order).toEqual([
        "committed",
        "onClaimCommitted",
        "invalidateMatchGeneration",
      ]);
      invalidateSpy.mockRestore();
    });

    it("records null winner for admin termination and skips score persistence", async () => {
      // Create match first to populate stateMachines map
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r1");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);

      // Admin termination path: winnerId === null, isAdminTermination === true
      await service.finishMatch("m1", null, "r1", true);

      // Match update records null winner (idempotent updateMany)
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: "m1", status: { not: MatchStatus.FINISHED } },
        data: {
          status: MatchStatus.FINISHED,
          winnerId: null,
          endedAt: expect.any(Date),
        },
      });
      // Room status still updated
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { status: "FINISHED" },
        select: { code: true },
      });
      // Redis state cleaned
      expect(redis.del).toHaveBeenCalledWith("match:state:m1");
      // H2 fix: the match+room update is wrapped in $transaction.
      // createMatch also uses $transaction (1), plus finishMatch (1) = 2.
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      const txArg = vi.mocked(prisma.$transaction).mock.calls[1][0];
      expect(typeof txArg).toBe("function");
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });

    it("persists scores for a natural match ending with no winner (isAdminTermination = false)", async () => {
      // Create match first to populate stateMachines map
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r1");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);

      // Natural match ending with no winner: winnerId === null, isAdminTermination === false
      await service.finishMatch("m1", null, "r1", false);

      // Match update records null winner (idempotent updateMany)
      expect(prisma.match.updateMany).toHaveBeenCalledWith({
        where: { id: "m1", status: { not: MatchStatus.FINISHED } },
        data: {
          status: MatchStatus.FINISHED,
          winnerId: null,
          endedAt: expect.any(Date),
        },
      });
      // Room status still updated
      expect(prisma.room.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { status: "FINISHED" },
        select: { code: true },
      });
      // Since it ended naturally, buildScoreUpdateOps runs bulk SQL updates
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });

    it("swallows non-Error Redis delete failures when finishing a match", async () => {
      // Create match first to populate stateMachines map
      const room = {
        id: "r2",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m2",
        roomId: "r2",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r2");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m2",
        roomId: "r2",
      } as any);
      // Non-Error rejection to cover `String(error)` in the warning path.
      vi.mocked(redis.del).mockRejectedValueOnce("redis del boom (string)");

      await service.finishMatch("m2", "u1", "r2");

      expect(redis.del).toHaveBeenCalledWith("match:state:m2");
      expect(prisma.match.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "m2", status: { not: MatchStatus.FINISHED } },
          data: expect.objectContaining({ winnerId: "u1" }),
        }),
      );
    });

    it("swallows Error Redis delete failures when finishing a match", async () => {
      const loggerWarnSpy = vi.spyOn((service as any).logger, "warn");

      const room = {
        id: "r2b",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m2b",
        roomId: "r2b",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r2b");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m2b",
        roomId: "r2b",
      } as any);
      vi.mocked(redis.del).mockRejectedValueOnce(new Error("redis del boom"));

      await service.finishMatch("m2b", "u1", "r2b");

      expect(loggerWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to delete Redis state for match m2b"),
      );
    });

    it("swallows score persistence failures before finishing a match", async () => {
      const room = {
        id: "r3",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m3",
        roomId: "r3",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r3");

      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m3",
        roomId: "r3",
      } as any);
      // Throw a string to cover the non-Error branch in the score
      // persistence catch.
      vi.mocked(prisma.$transaction).mockRejectedValueOnce(
        "score tx boom (string)",
      );

      // H2 fix: the $transaction failure now propagates. The
      // function does not silently swallow the error; instead, the
      // operator sees a clear failure and the in-memory state
      // stays intact (no half-cleanup).
      await expect(service.finishMatch("m3", "u1", "r3")).rejects.toThrow(
        "score tx boom (string)",
      );

      expect(prisma.$transaction).toHaveBeenCalled();
      // In-memory state was NOT cleaned up on failure.
      const internalMap = (service as any).stateMachines as Map<
        string,
        unknown
      >;
      expect(internalMap.has("m3")).toBe(true);
    });

    it("is idempotent across concurrent finishMatch calls (winner vs loser state machine)", async () => {
      // Two callers race to finish the same matchId with different
      // winnerIds / state machines. The two-phase claim guards the
      // invariant: the FIRST caller's pre-check `match.updateMany`
      // returns count: 1 (claim succeeded), and the second caller's
      // pre-check returns count: 0 (already FINISHED), so the second
      // caller short-circuits to the canonical row without re-running
      // score persistence or Redis cleanup.
      //
      // Expected `match.updateMany` call count: 3 — pre-check #1
      // (claim winner), pre-check #2 (claim loser → count: 0 →
      // short-circuit), then the in-transaction re-claim inside the
      // winner's transaction (returns count: 0 — the row is now
      // FINISHED so the filter rejects it).
      //
      // To force a true race — both calls reaching the transaction
      // step before either resolves — we wrap $transaction in a
      // barrier. Both finishMatch promises are created, then the
      // barrier is released; whichever finishes `$transaction` first
      // wins, the other observes the canonical match row.
      const room = {
        id: "r_concurrent",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m_concurrent",
        roomId: "r_concurrent",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r_concurrent");

      const canonicalMatch = {
        id: "m_concurrent",
        roomId: "r_concurrent",
        status: MatchStatus.FINISHED,
        winnerId: "u1",
        endedAt: new Date(),
      };
      vi.mocked(prisma.match.findUnique).mockResolvedValue(
        canonicalMatch as any,
      );

      // Both updateMany calls are mocked up front. The winner claim returns count: 1
      // and the loser claim returns count: 0 inside their respective transactions.
      vi.mocked(prisma.match.updateMany)
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      // Synchronization barrier — $transaction awaits it before
      // resolving, so both finishMatch promises queue at the
      // transaction step and overlap on the status-transition /
      // score-write phase.
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      vi.mocked(prisma.$transaction).mockImplementation(async (ops) => {
        await barrier;
        if (Array.isArray(ops)) return Promise.all(ops);
        return ops(prisma);
      });

      const executeRawBefore = vi.mocked(prisma.$executeRaw).mock.calls.length;
      const redisDelBefore = vi.mocked(redis.del).mock.calls.length;

      // Kick off both finishMatch calls BEFORE awaiting either.
      const firstPromise = service.finishMatch(
        "m_concurrent",
        "u1",
        "r_concurrent",
      );
      const secondPromise = service.finishMatch(
        "m_concurrent",
        "u2",
        "r_concurrent",
      );

      // Release the barrier so both transactions resolve.
      releaseBarrier();

      const [firstResult, secondResult] = await Promise.all([
        firstPromise,
        secondPromise,
      ]);

      const executeRawAfter = vi.mocked(prisma.$executeRaw).mock.calls.length;
      const redisDelAfter = vi.mocked(redis.del).mock.calls.length;

      // Both calls return the canonical match row.
      expect(firstResult).toEqual(canonicalMatch);
      expect(secondResult).toEqual(canonicalMatch);

      // Two match.updateMany calls total (one in winner's transaction,
      // one in loser's transaction).
      expect(prisma.match.updateMany).toHaveBeenCalledTimes(2);
      const updateResults = vi
        .mocked(prisma.match.updateMany)
        .mock.results.slice(0, 2)
        .map((r) => r.value as Promise<{ count: number }>);
      const counts = await Promise.all(updateResults).then((rows) =>
        rows.map((r) => r.count).sort(),
      );
      expect(counts).toEqual([0, 1]);

      // Only the winner executed bulk score + ELO SQL updates (2 statements max:
      // 1 match_players UPDATE, optional 1 users ELO UPDATE).
      expect(executeRawAfter - executeRawBefore).toBe(2);
      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      expect(mpSql.values).toEqual(
        expect.arrayContaining(["m_concurrent", "u1", "u2", 0, null]),
      );

      // Redis cleanup ran only on the winner's path — the winner reaches
      // the post-transaction block which deletes stateKey + revisionKey
      // + answerHashKey + 2 short-lived cache keys (5 calls total). The loser returns early on `count: 0` before
      // touching Redis, so the total delta is exactly the winner's 5
      // calls (no doubling).
      expect(redisDelAfter - redisDelBefore).toBe(5);
      expect(redis.del).toHaveBeenCalledWith("match:state:m_concurrent");
      expect(redis.del).toHaveBeenCalledWith(
        "match:state-revision:m_concurrent",
      );
      expect(redis.del).toHaveBeenCalledWith("match:answers:m_concurrent");
      expect(redis.del).toHaveBeenCalledWith(matchCacheKey("m_concurrent"));
      expect(redis.del).toHaveBeenCalledWith("cache:match:room:m_concurrent");

      // In-memory state-machine eviction. The WINNER's path reaches the
      // post-transaction block and runs `stateMachines.delete(matchId)`
      // — the only call site that touches the map. The loser's path
      // is a pure early-return (sees `count: 0`); it does NOT also
      // delete the entry, so the winner's `delete` is what makes the
      // map end up empty after both calls resolve.
      const internalMap = (service as any).stateMachines as Map<
        string,
        unknown
      >;
      // After both calls resolve, the state machine map MUST be empty.
      // The loser's branch doesn't re-evict; the winner's branch does.
      expect(internalMap.has("m_concurrent")).toBe(false);
    });
  });

  describe("finishMatch generation invalidation & persistent retry", () => {
    const setupMatchStateMachine = (matchId: string) => {
      const sm = new MatchStateMachine(matchId, "r_test", [
        {
          id: "u1",
          name: "User1",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
        {
          id: "u2",
          name: "User2",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      (service as any).stateMachines.set(matchId, sm);
      return sm;
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      service.onModuleDestroy();
      vi.useRealTimers();
    });

    it("persists generation invalidation retry when redis.eval fails initially, recovering on timer tick", async () => {
      setupMatchStateMachine("m_retry");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m_retry",
        roomId: "r_retry",
      } as any);

      // Fail initial redis.eval
      vi.mocked(redis.eval).mockRejectedValueOnce(
        new Error("Redis transient error"),
      );

      await service.finishMatch("m_retry", "u1", "r_retry");

      expect(redis.eval).toHaveBeenCalledWith(
        INCR_MATCH_GENERATION_SCRIPT,
        [matchGenerationKey("m_retry")],
        [String(MATCH_CACHE_TTL_SEC)],
      );

      // Verify pending invalidation flag is set
      expect(service.hasPendingGenerationInvalidation("m_retry")).toBe(true);

      // While invalidation is pending, getMatch should not write to cache
      vi.mocked(redis.mget).mockResolvedValue([null, null]);
      await service.getMatch("m_retry");
      expect(redis.mget).not.toHaveBeenCalled();
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.setIfGenMatches).not.toHaveBeenCalled();

      // Fast-forward timer to trigger retry (attempt 2 delay: 100ms)
      vi.mocked(redis.eval).mockResolvedValue(2 as any);
      vi.mocked(redis.del).mockClear();
      await vi.advanceTimersByTimeAsync(100);

      // Verify retry succeeded, flag is cleared, cache was cleared
      expect(service.hasPendingGenerationInvalidation("m_retry")).toBe(false);
      expect(redis.del).toHaveBeenCalledWith(matchCacheKey("m_retry"));
      expect(redis.del).toHaveBeenCalledWith("cache:match:room:m_retry");

      // Now subsequent getMatch is free to cache
      await service.getMatch("m_retry");
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect(redis.mget).toHaveBeenNthCalledWith(
        1,
        matchCacheKey("m_retry"),
        matchGenerationKey("m_retry"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.setIfGenMatches).toHaveBeenCalled();
    });

    it("retries with exponential backoff on multiple redis.eval failures until recovery", async () => {
      setupMatchStateMachine("m_backoff");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m_backoff",
        roomId: "r_backoff",
      } as any);

      // Fail attempts 1, 2, 3 of INCR_MATCH_GENERATION_SCRIPT (room cache
      // invalidation also invokes redis.eval during finishMatch).
      let genAttempt = 0;
      vi.mocked(redis.eval).mockImplementation(async (script) => {
        if (script === INCR_MATCH_GENERATION_SCRIPT) {
          genAttempt += 1;
          if (genAttempt <= 3) {
            throw new Error(`Redis error ${genAttempt}`);
          }
          return 4;
        }
        return 1;
      });

      await service.finishMatch("m_backoff", "u1", "r_backoff");
      expect(service.hasPendingGenerationInvalidation("m_backoff")).toBe(true);

      // Attempt 2 fires at +100ms
      await vi.advanceTimersByTimeAsync(100);
      expect(service.hasPendingGenerationInvalidation("m_backoff")).toBe(true);

      // Attempt 3 fires at +200ms
      await vi.advanceTimersByTimeAsync(200);
      expect(service.hasPendingGenerationInvalidation("m_backoff")).toBe(true);

      // Attempt 4 fires at +400ms and succeeds
      await vi.advanceTimersByTimeAsync(400);
      expect(service.hasPendingGenerationInvalidation("m_backoff")).toBe(false);
    });

    it("stops retrying and clears pending invalidation when retry attempts exceed maximum limit", async () => {
      setupMatchStateMachine("m_max_retries");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m_max_retries",
        roomId: "r_max_retries",
      } as any);

      // Always fail redis.eval
      vi.mocked(redis.eval).mockRejectedValue(
        new Error("Redis persistent failure"),
      );

      await service.finishMatch("m_max_retries", "u1", "r_max_retries");
      expect(service.hasPendingGenerationInvalidation("m_max_retries")).toBe(
        true,
      );

      // Attempt 1 failed in finishMatch.
      // Attempt 2 fires at +100ms
      await vi.advanceTimersByTimeAsync(100);
      expect(service.hasPendingGenerationInvalidation("m_max_retries")).toBe(
        true,
      );

      // Attempt 3 fires at +200ms
      await vi.advanceTimersByTimeAsync(200);
      expect(service.hasPendingGenerationInvalidation("m_max_retries")).toBe(
        true,
      );

      // Attempt 4 fires at +400ms
      await vi.advanceTimersByTimeAsync(400);
      expect(service.hasPendingGenerationInvalidation("m_max_retries")).toBe(
        true,
      );

      // Attempt 5 fires at +800ms (reaches MAX_GENERATION_INVALIDATION_ATTEMPTS = 5)
      await vi.advanceTimersByTimeAsync(800);
      expect(service.hasPendingGenerationInvalidation("m_max_retries")).toBe(
        false,
      );

      // Advance time further to confirm no further retries occur
      await vi.advanceTimersByTimeAsync(2000);
      const genCalls = vi
        .mocked(redis.eval)
        .mock.calls.filter(
          ([script]) => script === INCR_MATCH_GENERATION_SCRIPT,
        );
      expect(genCalls).toHaveLength(5);
    });

    it("handles two overlapping invalidations on the same matchId without orphan timers or premature state clearing", async () => {
      let resolveFirstIncr!: (val: number) => void;
      const firstIncrPromise = new Promise<number>((resolve) => {
        resolveFirstIncr = resolve;
      });

      // First invalidation starts but remains pending on redis.eval
      vi.mocked(redis.eval).mockImplementationOnce(() => firstIncrPromise);
      void service.invalidateMatchGeneration("m_overlap");
      await vi.advanceTimersByTimeAsync(0);
      expect(service.hasPendingGenerationInvalidation("m_overlap")).toBe(true);

      // Second invalidation is triggered while first is still pending, but fails attempt 1
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("Redis error 2"));
      void service.invalidateMatchGeneration("m_overlap");
      await vi.advanceTimersByTimeAsync(0);
      expect(service.hasPendingGenerationInvalidation("m_overlap")).toBe(true);

      // Resolve the first invalidation's redis.eval call
      resolveFirstIncr(1);
      await vi.advanceTimersByTimeAsync(0);

      // Assert the older epoch cannot clear the newer pending state
      expect(service.hasPendingGenerationInvalidation("m_overlap")).toBe(true);

      // Second invalidation's retry attempt 2 succeeds at +100ms
      vi.mocked(redis.eval).mockResolvedValueOnce(2);
      await vi.advanceTimersByTimeAsync(100);

      expect(service.hasPendingGenerationInvalidation("m_overlap")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect((service as any).invalidationTimers.has("m_overlap")).toBe(false);

      // Advance time further to confirm no further retries occur
      await vi.advanceTimersByTimeAsync(2000);
      expect(redis.eval).toHaveBeenCalledTimes(3);
      expect(service.hasPendingGenerationInvalidation("m_overlap")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cleans up all pending invalidation timers onModuleDestroy", async () => {
      setupMatchStateMachine("m_destroy");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m_destroy",
        roomId: "r_destroy",
      } as any);
      vi.mocked(redis.eval).mockRejectedValueOnce(new Error("Redis error"));

      await service.finishMatch("m_destroy", "u1", "r_destroy");
      expect(service.hasPendingGenerationInvalidation("m_destroy")).toBe(true);

      service.onModuleDestroy();

      // Advance timers — no further retry should run
      await vi.advanceTimersByTimeAsync(5000);
      // INCR_MATCH_GENERATION_SCRIPT only called once for the initial attempt
      const genCalls = vi
        .mocked(redis.eval)
        .mock.calls.filter(
          ([script]) => script === INCR_MATCH_GENERATION_SCRIPT,
        );
      expect(genCalls).toHaveLength(1);
    });

    it("bounds a never-resolving redis.eval in finishMatch so cleanup still runs and retries recover", async () => {
      setupMatchStateMachine("m_hang");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m_hang",
        roomId: "r_hang",
      } as any);

      // Simulate an EVAL command sent over TCP that never receives a response
      vi.mocked(redis.eval).mockImplementationOnce(() => new Promise(() => {}));

      let finished = false;
      const finishPromise = service
        .finishMatch("m_hang", "u1", "r_hang")
        .then((res) => {
          finished = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(GENERATION_INVALIDATION_TIMEOUT_MS - 1);
      expect(finished).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await finishPromise;
      expect(finished).toBe(true);

      // Redis cleanup and in-memory cleanup still ran after the eval deadline expired
      expect(redis.del).toHaveBeenCalledWith(matchCacheKey("m_hang"));
      expect(redis.del).toHaveBeenCalledWith("cache:match:room:m_hang");
      expect((service as any).stateMachines.has("m_hang")).toBe(false);
      expect(service.hasPendingGenerationInvalidation("m_hang")).toBe(true);

      // Background retry (attempt 2 at +100ms) recovers and clears pending invalidation
      vi.mocked(redis.eval).mockResolvedValueOnce(1 as any);
      await vi.advanceTimersByTimeAsync(100);
      expect(service.hasPendingGenerationInvalidation("m_hang")).toBe(false);
    });
  });

  describe("saveRound", () => {
    it("creates match round record", async () => {
      vi.mocked(prisma.matchRound.create).mockResolvedValue({
        id: "round1",
      } as any);
      await service.saveRound("m1", 1, "q1");
      expect(prisma.matchRound.create).toHaveBeenCalledWith({
        data: { matchId: "m1", roundNo: 1, questionId: "q1" },
      });
    });
  });

  describe("saveAnswer", () => {
    it("creates answer record", async () => {
      vi.mocked(prisma.answer.create).mockResolvedValue({ id: "a1" } as any);
      await service.saveAnswer("m1", "round1", "u1", "A", true, 500);
      expect(prisma.answer.create).toHaveBeenCalledWith({
        data: {
          matchId: "m1",
          roundId: "round1",
          userId: "u1",
          answer: "A",
          isCorrect: true,
          responseTimeMs: 500,
        },
      });
    });
  });

  describe("saveAnswers", () => {
    it("creates multiple answer records in a batch", async () => {
      vi.mocked(prisma.answer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      const answers = [
        {
          matchId: "m1",
          roundId: "round1",
          userId: "u1",
          answer: "A",
          isCorrect: true,
          responseTimeMs: 500,
        },
        {
          matchId: "m1",
          roundId: "round1",
          userId: "u2",
          answer: "B",
          isCorrect: false,
          responseTimeMs: 800,
        },
      ];
      const result = await service.saveAnswers(answers);
      expect(result.count).toBe(2);
      expect(prisma.answer.createMany).toHaveBeenCalledWith({
        data: answers,
      });
    });

    it("returns count 0 and does not call prisma when answers is empty", async () => {
      const result = await service.saveAnswers([]);
      expect(result.count).toBe(0);
      expect(prisma.answer.createMany).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // Atomic round+answers persistence (endRound H2-style fix)
  // ============================================================
  describe("saveRoundAndAnswers", () => {
    it("creates the round row and the batched answers in a single $transaction", async () => {
      vi.mocked(prisma.matchRound.create).mockResolvedValue({
        id: "round-1",
      } as any);
      vi.mocked(prisma.answer.createMany).mockResolvedValue({
        count: 2,
      } as any);

      const answers = [
        {
          userId: "u1",
          answer: "A",
          isCorrect: true,
          responseTimeMs: 500,
        },
        {
          userId: "u2",
          answer: "B",
          isCorrect: false,
          responseTimeMs: 800,
        },
      ];

      const round = await service.saveRoundAndAnswers("m1", 1, "q1", answers);

      expect(round).toEqual({ id: "round-1" });
      // The single $transaction callback is the only thing that
      // touches the DB; the order inside is round first, then
      // answers, so the foreign-key roundId is established before
      // any answer row references it.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.matchRound.create).toHaveBeenCalledWith({
        data: { matchId: "m1", roundNo: 1, questionId: "q1" },
      });
      expect(prisma.answer.createMany).toHaveBeenCalledWith({
        data: [
          {
            matchId: "m1",
            roundId: "round-1",
            userId: "u1",
            answer: "A",
            isCorrect: true,
            responseTimeMs: 500,
          },
          {
            matchId: "m1",
            roundId: "round-1",
            userId: "u2",
            answer: "B",
            isCorrect: false,
            responseTimeMs: 800,
          },
        ],
      });
    });

    it("skips the answer batch but still creates the round row when answers is empty", async () => {
      // An all-timeout round (nobody answered) is a normal case.
      // The round row must still land so the round counter
      // advances; the answer batch is a no-op.
      vi.mocked(prisma.matchRound.create).mockResolvedValue({
        id: "round-empty",
      } as any);

      const round = await service.saveRoundAndAnswers("m1", 3, "q3", []);

      expect(round).toEqual({ id: "round-empty" });
      expect(prisma.matchRound.create).toHaveBeenCalledTimes(1);
      expect(prisma.answer.createMany).not.toHaveBeenCalled();
    });

    it("propagates a transaction rollback so partial writes are impossible", async () => {
      // Regression test: a failure on the answer batch (e.g.
      // transient Prisma error) MUST NOT leave a stray round row
      // behind. The two operations live in one $transaction; the
      // surrounding caller relies on this to avoid the
      // "ROUND_EVALUATING + P2002 on retry" stall.
      vi.mocked(prisma.matchRound.create).mockResolvedValue({
        id: "round-x",
      } as any);
      vi.mocked(prisma.answer.createMany).mockRejectedValue(
        new Error("write conflict"),
      );

      await expect(
        service.saveRoundAndAnswers("m1", 1, "q1", [
          { userId: "u1", answer: "A", isCorrect: true, responseTimeMs: 100 },
        ]),
      ).rejects.toThrow("write conflict");
    });

    it("treats a concurrent P2002 unique-constraint violation as an idempotent no-op", async () => {
      // A second caller (e.g. the persist-retry loop in
      // `MatchRoundRunner.endRound`) committed the round between our
      // pre-check and create. The defensive catch in `saveRoundAndAnswers`
      // should resolve with the existing round row instead of throwing.
      const { Prisma } = await import("@prisma/client");
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`matchId`,`roundNo`)",
        { code: "P2002", clientVersion: "test" },
      );
      vi.mocked(prisma.$transaction).mockRejectedValueOnce(p2002);
      vi.mocked(prisma.matchRound.findUnique).mockResolvedValue({
        id: "round-prior",
      } as any);

      const round = await service.saveRoundAndAnswers("m1", 1, "q1", [
        { userId: "u1", answer: "A", isCorrect: true, responseTimeMs: 100 },
      ]);

      expect(round).toEqual({ id: "round-prior" });
      expect(prisma.matchRound.findUnique).toHaveBeenCalledWith({
        where: { matchId_roundNo: { matchId: "m1", roundNo: 1 } },
      });
    });

    it("rethrows a P2002 unique-constraint violation when no prior round row is found", async () => {
      // Defensive: if Prisma reports P2002 but the follow-up
      // findUnique returns null (e.g. someone deleted the row between
      // the failed create and the recovery probe), we surface the
      // original error rather than silently succeeding.
      const { Prisma } = await import("@prisma/client");
      const p2002 = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`matchId`,`roundNo`)",
        { code: "P2002", clientVersion: "test" },
      );
      vi.mocked(prisma.$transaction).mockRejectedValueOnce(p2002);
      vi.mocked(prisma.matchRound.findUnique).mockResolvedValue(null);

      await expect(
        service.saveRoundAndAnswers("m1", 1, "q1", [
          { userId: "u1", answer: "A", isCorrect: true, responseTimeMs: 100 },
        ]),
      ).rejects.toBe(p2002);
    });
  });

  // ============================================================
  // B2: finishMatch persists accumulated scores to DB
  // ============================================================
  describe("finishMatch (B2 — score persistence)", () => {
    /**
     * Run a round where each player answers with the given correctness and responseTime.
     * Uses the public state machine API to actually accumulate scores.
     * `roundIndex` 0 = first round (transitions CREATED → COUNTDOWN → ROUND_ACTIVE).
     * Subsequent rounds transition ROUND_RESULT → ROUND_ACTIVE.
     */
    const playRound = async (
      matchId: string,
      answers: Array<{
        playerId: string;
        answer: string;
        isCorrect: boolean;
        responseTimeMs: number;
      }>,
      roundIndex = 0,
    ) => {
      const sm = await service.getStateMachine(matchId);
      if (!sm) throw new Error("State machine not found");

      if (roundIndex === 0) {
        sm.transition(MatchStatus.COUNTDOWN);
      }
      sm.transition(MatchStatus.ROUND_ACTIVE);
      const round = sm.startRound({
        id: `q-${matchId}-${roundIndex}`,
        content: "?",
        options: ["A", "B"],
        correctAnswer: "A",
      });
      for (const a of answers) {
        try {
          sm.submitAnswer(
            a.playerId,
            a.answer,
            round.startedAt + a.responseTimeMs,
          );
        } catch {
          // ignore - might already be eliminated
        }
      }
      sm.transition(MatchStatus.ROUND_EVALUATING);
      sm.evaluateRound();
      sm.transition(MatchStatus.ROUND_RESULT);
    };

    const setupMatch = async (
      matchId: string,
      roomId: string,
      playerIds: string[],
    ) => {
      const room = {
        id: roomId,
        players: playerIds.map((id, i) => ({
          user: { id, username: `User${i + 1}` },
        })),
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: matchId,
        roomId,
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: playerIds.length,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      vi.mocked(prisma.match.update).mockResolvedValue({
        id: matchId,
        roomId,
      } as any);
      vi.mocked(prisma.match.updateMany).mockResolvedValue({
        count: 1,
      } as any);
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: matchId,
        roomId,
      } as any);

      await service.createMatch(roomId);
    };

    it("persists accumulated scores to match_players for all players", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Round 1: u1 correct fast (200ms → 149pts), u2 correct slow (8000ms → 100pts)
      await playRound("m1", [
        { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
        { playerId: "u2", answer: "A", isCorrect: true, responseTimeMs: 8000 },
      ]);

      // Capture the return value of the single, meaningful
      // `finishMatch` call. The previous version of this test
      // (code review 2026-06-14) called `finishMatch` a second
      // time to capture the return value, but by then the state
      // machine had already been evicted by the first call, so
      // `buildScoreUpdateOps` returned `[]`. That meant the
      // assertion only verified the empty-ops path, NOT the
      // actual `scoreUpdateOps.length > 0` path that the H2
      // index-lookup fix was written for. The fix: assert the
      // return value on the same call where `scoreUpdateOps`
      // contains the two score updates we're verifying below.
      const finishResult = await service.finishMatch("m1", "u1", "r1");

      // Verify $transaction was invoked for createMatch + finishMatch
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      const txArg = vi.mocked(prisma.$transaction).mock.calls[1][0];
      expect(typeof txArg).toBe("function");

      expect(finishResult).toEqual(
        expect.objectContaining({ id: "m1", roomId: "r1" }),
      );

      // Bulk SQL updates: 1 UPDATE "match_players" + 1 UPDATE "users"
      const rawCalls = vi.mocked(prisma.$executeRaw).mock.calls as Array<
        [{ sql: string; values: unknown[] }]
      >;
      expect(rawCalls).toHaveLength(2);
      // match_players rows: (matchId, userId, score, cardsPlayed, classId, eloBefore, eloAfter, eloDelta)
      expect(rawCalls[0][0].sql).toContain('UPDATE "match_players"');
      expect(rawCalls[0][0].sql).toContain('mp."matchId" = v."matchId"');
      expect(rawCalls[0][0].sql).toContain('mp."userId" = v."userId"');
      expect(rawCalls[0][0].values).toEqual([
        "m1",
        "u1",
        149,
        0,
        null,
        1200,
        1216,
        16,
        "m1",
        "u2",
        110,
        0,
        null,
        1200,
        1184,
        -16,
      ]);
      // users rows: (id, delta) and updatedAt refresh
      expect(rawCalls[1][0].sql).toContain('UPDATE "users"');
      expect(rawCalls[1][0].sql).toContain('"updatedAt" = NOW()');
      expect(rawCalls[1][0].values).toEqual(["u1", 16, "u2", -16]);
    });

    it("restores state machine from Redis and persists scores when evicted from memory", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Round 1: u1 correct fast (200ms → 149pts), u2 correct slow (8000ms → 110pts)
      await playRound("m1", [
        { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
        { playerId: "u2", answer: "A", isCorrect: true, responseTimeMs: 8000 },
      ]);

      const sm = await service.getStateMachine("m1");
      const serialized = sm!.serialize();

      // Manually evict state machine from memory, but Redis contains serialized state
      const internalMap = (service as any).stateMachines as Map<
        string,
        unknown
      >;
      expect(internalMap.has("m1")).toBe(true);
      internalMap.delete("m1");
      vi.mocked(redis.get).mockResolvedValueOnce(serialized);

      await service.finishMatch("m1", "u1", "r1");

      // Scores are persisted through the restored state machine
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(prisma.match.updateMany).toHaveBeenCalled();
      expect(prisma.room.update).toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      expect(mpSql.values).toEqual(
        expect.arrayContaining(["m1", "u1", 149, "u2", 110]),
      );
    });

    it("aborts finish transaction with error when state machine is missing from memory and Redis", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Manually evict state machine and ensure Redis returns null
      const internalMap = (service as any).stateMachines as Map<
        string,
        unknown
      >;
      expect(internalMap.has("m1")).toBe(true);
      internalMap.delete("m1");
      vi.mocked(redis.get).mockResolvedValue(null);

      await expect(service.finishMatch("m1", "u1", "r1")).rejects.toThrow(
        "Failed to finalize match m1: state machine not found in memory or Redis",
      );

      // Score updates should NOT have been committed
      expect(prisma.matchPlayer.updateMany).not.toHaveBeenCalled();
    });

    it("aborts finish transaction with error when state machine has empty player scores", async () => {
      const emptySm = {
        getPlayerScores: vi.fn().mockReturnValue([]),
      } as unknown as MatchStateMachine;
      (service as any).stateMachines.set("m1", emptySm);

      await expect(service.finishMatch("m1", "u1", "r1")).rejects.toThrow(
        "Failed to finalize match m1: state machine has empty player scores",
      );

      expect(prisma.matchPlayer.updateMany).not.toHaveBeenCalled();
    });

    it("persists score 0 for players who never answered correctly", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Round 1: u1 correct, u2 wrong
      await playRound("m1", [
        { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
        { playerId: "u2", answer: "B", isCorrect: false, responseTimeMs: 500 },
      ]);

      await service.finishMatch("m1", "u1", "r1");

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      const u2Idx = mpSql.values.indexOf("u2");
      expect(u2Idx).toBeGreaterThanOrEqual(0);
      expect(mpSql.values[u2Idx + 1]).toBe(0);
    });

    it("propagates the transaction error when the atomic write fails (H2)", async () => {
      // H2 fix follow-up: the previous behaviour was to swallow
      // the score-write error and continue with match+room updates.
      // That was the bug — a partial write left the DB inconsistent.
      // The new contract: $transaction is atomic, so ANY error
      // rolls back ALL writes and the function throws. Operators
      // see a clear failure rather than silent data corruption.
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Make $transaction fail
      vi.mocked(prisma.$transaction).mockRejectedValueOnce(
        new Error("DB transaction failed"),
      );

      // The error is propagated; the function does not swallow it.
      await expect(service.finishMatch("m1", "u1", "r1")).rejects.toThrow(
        "DB transaction failed",
      );

      // The in-memory stateMachines map should NOT have been
      // touched: cleanup happens only on success. (Otherwise a
      // failed transaction would leave a half-clean state where
      // a retry's getStateMachine would return undefined.)
      const internalMap = (service as any).stateMachines as Map<
        string,
        unknown
      >;
      expect(internalMap.has("m1")).toBe(true);
    });

    it("accumulates score across multiple rounds correctly", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Round 1: u1 correct fast (200ms → 149pts), u2 correct slow (4000ms → 130pts)
      await playRound(
        "m1",
        [
          { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
          {
            playerId: "u2",
            answer: "A",
            isCorrect: true,
            responseTimeMs: 4000,
          },
        ],
        0,
      );
      // Round 2: u1 correct fast again (200ms → 149pts), u2 wrong (eliminated)
      await playRound(
        "m1",
        [
          { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
          // u2 already eliminated, can't submit
        ],
        1,
      );

      await service.finishMatch("m1", "u1", "r1");

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      const u1Idx = mpSql.values.indexOf("u1");
      const u2Idx = mpSql.values.indexOf("u2");
      // u1: 149 + 149 = 298
      expect(mpSql.values[u1Idx + 1]).toBe(298);
      // u2: only round 1 correct = 130
      expect(mpSql.values[u2Idx + 1]).toBe(130);
    });

    it("counts CARD_RESOLVED events per player as cardsPlayed", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Assign classes so playCard is allowed
      const sm = await service.getStateMachine("m1");
      sm!.classAssignment(["u1", "u2"], "seed-1");

      // Start round 1 and play card while round is active
      sm!.transition(MatchStatus.COUNTDOWN);
      sm!.transition(MatchStatus.ROUND_ACTIVE);
      const round = sm!.startRound({
        id: "q-m1-0",
        content: "?",
        options: ["A", "B"],
        correctAnswer: "A",
      });

      // Manually inject CARD_RESOLVED events via playCard.
      // `playCard` takes a `CardId` (string) and a `CardEffect` keyed
      // by `kind`; the legacy `attackCard` object + `{ type, power,
      // targets }` payload predates the v1 card catalog and is
      // rejected by the runtime guard.
      const cardId = "CB-1" as CardId;
      const effect: CardEffect = {
        kind: "TIMER_MODIFY",
        deltaMs: -5000,
        targetCount: 1,
      };
      const result = sm!.playCard("u1", cardId, 1, effect, ["u2"], 1000);
      // TIMER_MODIFY is a MUTATION effect — must NOT carry an
      // expiresAtServer stamp on either the return value or the
      // persisted event payload.
      expect(result.expiresAtServer).toBeNull();
      expect(result.remainingMs).toBeNull();
      // The persisted CARD_RESOLVED event payload must also carry
      // no expiry stamp (otherwise reconnect/rehydrate would
      // resurrect a MUTATION effect's "ghost" timer).
      const resolved = sm!
        .getEventLog()
        .find((e) => e.type === "CARD_RESOLVED");
      expect(resolved).toBeDefined();
      const payload = resolved!.payload as Record<string, unknown>;
      expect(payload.expiresAtServer ?? null).toBeNull();
      expect(payload.remainingMs ?? null).toBeNull();

      // Submit answers and complete the round
      sm!.submitAnswer("u1", "A", round.startedAt + 200);
      sm!.submitAnswer("u2", "A", round.startedAt + 8000);
      sm!.transition(MatchStatus.ROUND_EVALUATING);
      sm!.evaluateRound();
      sm!.transition(MatchStatus.ROUND_RESULT);

      await service.finishMatch("m1", "u1", "r1");

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      const u1Idx = mpSql.values.indexOf("u1");
      const u2Idx = mpSql.values.indexOf("u2");
      expect(mpSql.values[u1Idx + 2]).toBe(1);
      expect(mpSql.values[u2Idx + 2]).toBe(0);
    });

    it("sets classId from CLASS_ASSIGNED event", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      const sm = await service.getStateMachine("m1");
      sm!.classAssignment(["u1", "u2"], "seed-2");

      await playRound("m1", [
        { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
        { playerId: "u2", answer: "A", isCorrect: true, responseTimeMs: 8000 },
      ]);

      await service.finishMatch("m1", "u1", "r1");

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      const u1Idx = mpSql.values.indexOf("u1");
      const u2Idx = mpSql.values.indexOf("u2");
      const classLog = sm!
        .getEventLog()
        .find((e) => e.type === MatchEventType.CLASS_ASSIGNED)!
        .payload as ClassAssignedEvent;
      const expectedById = new Map(
        classLog.assignments.map((a) => [a.playerId, a.classId]),
      );
      expect(mpSql.values[u1Idx + 3]).toBe(expectedById.get("u1"));
      expect(mpSql.values[u2Idx + 3]).toBe(expectedById.get("u2"));
    });

    it("defaults cardsPlayed to 0 and classId to null when no events exist", async () => {
      await setupMatch("m1", "r1", ["u1", "u2"]);

      // Don't assign classes or play cards — just answer
      await playRound("m1", [
        { playerId: "u1", answer: "A", isCorrect: true, responseTimeMs: 200 },
        { playerId: "u2", answer: "A", isCorrect: true, responseTimeMs: 8000 },
      ]);

      await service.finishMatch("m1", "u1", "r1");

      const mpSql = vi.mocked(prisma.$executeRaw).mock.calls[0][0] as {
        values: unknown[];
      };
      const u1Idx = mpSql.values.indexOf("u1");
      expect(mpSql.values[u1Idx + 2]).toBe(0);
      expect(mpSql.values[u1Idx + 3]).toBeNull();
    });

    it("uses defineCommand / EVALSHA for match generation invalidation when client supports it", async () => {
      const incrMatchGeneration = vi.fn().mockResolvedValue(3);
      const client = {
        defineCommand: vi.fn((name: string) => {
          (client as Record<string, unknown>)[name] = incrMatchGeneration;
        }),
      };
      redis.getClient = vi.fn().mockReturnValue(client);

      await service.invalidateMatchGeneration("m-evalsha");

      expect(client.defineCommand).toHaveBeenCalledWith("incrMatchGeneration", {
        lua: INCR_MATCH_GENERATION_SCRIPT,
        numberOfKeys: 1,
      });
      expect(incrMatchGeneration).toHaveBeenCalledWith(
        matchGenerationKey("m-evalsha"),
        String(MATCH_CACHE_TTL_SEC),
      );
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("evicts idle and overflow non-owned stateMachines while preserving owned matches", () => {
      const now = 1_000_000;
      const smMap = (service as any).stateMachines as Map<string, unknown>;
      const accessMap = (service as any).stateMachineLastAccess as Map<
        string,
        number
      >;
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockImplementation((id) =>
        id === "owned-1"
          ? { fence: 1, leaseValue: "node-a:1", roomId: "r1" }
          : undefined,
      );

      // Pinned owned match stays even past TTL
      smMap.set("owned-1", {});
      accessMap.set("owned-1", now - STATE_MACHINE_CACHE_TTL_MS - 10_000);

      // Idle non-owned match is evicted
      smMap.set("stale-1", {});
      accessMap.set("stale-1", now - STATE_MACHINE_CACHE_TTL_MS - 1);

      // Fresh overflow matches trimmed down to STATE_MACHINE_CACHE_MAX_SIZE
      for (let i = 0; i < STATE_MACHINE_CACHE_MAX_SIZE + 5; i++) {
        smMap.set(`fresh-${i}`, {});
        accessMap.set(`fresh-${i}`, now - 100 + i * 0.01);
      }

      service.sweepCacheMaps(now);

      expect(smMap.has("owned-1")).toBe(true);
      expect(smMap.has("stale-1")).toBe(false);
      expect(smMap.size).toBe(STATE_MACHINE_CACHE_MAX_SIZE);
      expect(smMap.has("fresh-0")).toBe(false);
      expect(smMap.has(`fresh-${STATE_MACHINE_CACHE_MAX_SIZE + 4}`)).toBe(true);

      service.onModuleDestroy();
      expect(smMap.size).toBe(0);
    });

    it("getCachedStateMachine evicts expired non-owned entry but keeps expired owned entry", () => {
      const smMap = (service as any).stateMachines as Map<string, unknown>;
      const accessMap = (service as any).stateMachineLastAccess as Map<
        string,
        number
      >;
      const fakeOwned = { id: "owned" };
      const fakeStale = { id: "stale" };
      const oldTs = Date.now() - STATE_MACHINE_CACHE_TTL_MS - 1_000;
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockImplementation((id) =>
        id === "owned-ttl"
          ? { fence: 1, leaseValue: "node-a:1", roomId: "r1" }
          : undefined,
      );

      smMap.set("owned-ttl", fakeOwned);
      accessMap.set("owned-ttl", oldTs);
      smMap.set("stale-ttl", fakeStale);
      accessMap.set("stale-ttl", oldTs);

      expect(service.getCachedStateMachine("stale-ttl")).toBeUndefined();
      expect(smMap.has("stale-ttl")).toBe(false);
      expect(service.getCachedStateMachine("owned-ttl")).toBe(fakeOwned);
      expect(smMap.has("owned-ttl")).toBe(true);
    });

    it("applyUserEloIncrements skips empty and zero-delta entries without running raw SQL", async () => {
      const executeRaw = vi.fn().mockResolvedValue(1);
      const tx = { $executeRaw: executeRaw } as any;

      await (service as any).applyUserEloIncrements([], tx);
      await (service as any).applyUserEloIncrements(
        [{ userId: "u1", delta: 0 }],
        tx,
      );
      expect(executeRaw).not.toHaveBeenCalled();

      await (service as any).applyUserEloIncrements(
        [
          { userId: "u1", delta: 0 },
          { userId: "u2", delta: 12 },
        ],
        tx,
      );
      expect(executeRaw).toHaveBeenCalledTimes(1);
      expect(executeRaw.mock.calls[0][0].sql).toContain('"updatedAt" = NOW()');
      expect(executeRaw.mock.calls[0][0].values).toEqual(["u2", 12]);
    });

    it("pins bootstrap state machine during createMatch when cache already holds 500 owned matches", async () => {
      const smMap = (service as any).stateMachines as Map<string, unknown>;
      const accessMap = (service as any).stateMachineLastAccess as Map<
        string,
        number
      >;
      const now = Date.now();
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockImplementation((id) =>
        id.startsWith("owned-")
          ? { fence: 1, leaseValue: "node-a:1", roomId: "r-owned" }
          : undefined,
      );
      for (let i = 0; i < STATE_MACHINE_CACHE_MAX_SIZE; i++) {
        smMap.set(`owned-${i}`, {});
        accessMap.set(`owned-${i}`, now);
      }

      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r-boot",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      } as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-boot",
        roomId: "r-boot",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({ code: "BOOT" } as any);

      await service.createMatch("r-boot");

      expect(smMap.has("m-boot")).toBe(true);
      expect(redis.set).toHaveBeenCalledWith(
        "match:state:m-boot",
        expect.any(String),
        expect.any(Number),
      );
      expect(
        ((service as any).bootstrapPinnedMatches as Map<string, number>).has(
          "m-boot",
        ),
      ).toBe(false);
    });

    it("logs warning and continues bootstrap when room cache invalidation fails in createMatch", async () => {
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r-inv-fail",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      } as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-inv-fail",
        roomId: "r-inv-fail",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({
        code: "FAIL",
      } as any);
      vi.spyOn(
        (service as any).roomCache,
        "invalidateRoomDetails",
      ).mockRejectedValueOnce(new Error("cache down"));
      const warnSpy = vi.spyOn((service as any).logger, "warn");

      const created = await service.createMatch("r-inv-fail");

      expect(created.id).toBe("m-inv-fail");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to invalidate room cache after createMatch for room r-inv-fail (match m-inv-fail)",
        ),
        expect.any(Error),
      );
      expect((service as any).stateMachines.has("m-inv-fail")).toBe(true);
      expect(redis.set).toHaveBeenCalledWith(
        "match:state:m-inv-fail",
        expect.any(String),
        expect.any(Number),
      );
      expect(
        ((service as any).bootstrapPinnedMatches as Map<string, number>).has(
          "m-inv-fail",
        ),
      ).toBe(false);
    });

    it("cleans orphaned lastAccess entries and expires unowned botPlayerIdsCache entries", async () => {
      const botCache = (service as any).botPlayerIdsCache as Map<
        string,
        Set<string>
      >;
      const botAccess = (service as any).botPlayerIdsLastAccess as Map<
        string,
        number
      >;
      const smAccess = (service as any).stateMachineLastAccess as Map<
        string,
        number
      >;

      // Orphaned access entry with no backing map entry.
      smAccess.set("m-orphan", Date.now());
      service.sweepCacheMaps();
      expect(smAccess.has("m-orphan")).toBe(false);

      // Expired unowned botPlayerIdsCache entry triggers a fresh DB query.
      botCache.set("m-bot-exp", new Set(["old-bot"]));
      botAccess.set("m-bot-exp", Date.now() - 31 * 60 * 1000);
      vi.mocked(prisma.matchPlayer.findMany).mockResolvedValueOnce([
        { userId: "new-bot" },
      ] as never);

      const refreshed = await service.getBotPlayerIds("m-bot-exp");
      expect(refreshed).toEqual(new Set(["new-bot"]));
      expect(prisma.matchPlayer.findMany).toHaveBeenCalledTimes(1);
    });

    it("clears invalidation timers in onModuleDestroy", () => {
      const timer = setTimeout(() => undefined, 60_000);
      const timers = (service as any).invalidationTimers as Map<
        string,
        NodeJS.Timeout
      >;
      timers.set("m-timer", timer);

      service.onModuleDestroy();
      expect(timers.size).toBe(0);
    });

    it("unpins bootstrap state machine and updates revisions when initial write takes the fenced APPLIED path", async () => {
      matchOwnership.getOwnershipSnapshot.mockReturnValue({
        fence: 3,
        leaseValue: "node-a:3",
      });
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(redis.fencedStateSet).mockResolvedValueOnce("APPLIED");
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r-fenced",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      } as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-fenced",
        roomId: "r-fenced",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({
        code: "FENC",
      } as any);

      await service.createMatch("r-fenced");

      expect(redis.fencedStateSet).toHaveBeenCalledTimes(1);
      expect(
        ((service as any).bootstrapPinnedMatches as Map<string, number>).has(
          "m-fenced",
        ),
      ).toBe(false);
      expect((service as any).revisions.get("m-fenced")).toEqual({
        fence: 3,
        revision: 1,
      });
    });

    it("keeps bootstrap pin when initial fenced write returns RETRY", async () => {
      matchOwnership.getOwnershipSnapshot.mockReturnValue({
        fence: 3,
        leaseValue: "node-a:3",
      });
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(redis.fencedStateSet).mockResolvedValueOnce("RETRY");
      vi.mocked(prisma.room.findUnique).mockResolvedValue({
        id: "r-fenced-retry",
        players: [
          { user: { id: "u1", username: "Alice" } },
          { user: { id: "u2", username: "Bob" } },
        ],
      } as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m-fenced-retry",
        roomId: "r-fenced-retry",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({
        code: "RTRY",
      } as any);

      await service.createMatch("r-fenced-retry");

      expect(
        ((service as any).bootstrapPinnedMatches as Map<string, number>).has(
          "m-fenced-retry",
        ),
      ).toBe(true);
      expect((service as any).revisions.has("m-fenced-retry")).toBe(false);
    });

    it("expires stale bootstrap pins after BOOTSTRAP_PIN_TTL_MS during sweepCacheMaps", () => {
      const sm = new MatchStateMachine("m-stale-pin", "r1", []);
      const start = Date.now();
      (service as any).bootstrapPinnedMatches.set("m-stale-pin", start);
      (service as any).stateMachines.set("m-stale-pin", sm);
      (service as any).stateMachineLastAccess.set("m-stale-pin", start);

      service.sweepCacheMaps(start + BOOTSTRAP_PIN_TTL_MS + 1);
      expect(
        ((service as any).bootstrapPinnedMatches as Map<string, number>).has(
          "m-stale-pin",
        ),
      ).toBe(false);
      // Still within STATE_MACHINE_CACHE_TTL_MS until SM TTL elapses.
      expect((service as any).stateMachines.has("m-stale-pin")).toBe(true);

      service.sweepCacheMaps(start + STATE_MACHINE_CACHE_TTL_MS + 1);
      expect((service as any).stateMachines.has("m-stale-pin")).toBe(false);
    });
  });

  describe("persistStateMachine fenced CAS (B2c)", () => {
    // Load a machine into the in-memory cache via getStateMachine, then persist.
    const loadMachine = async (matchId: string) => {
      const sm = new MatchStateMachine(matchId, "r1", [
        {
          id: "p1",
          name: "A",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      vi.mocked(redis.get).mockResolvedValueOnce(sm.serialize());
      await service.getStateMachine(matchId);
    };

    it("routes an owned match through fencedStateSet and returns APPLIED", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 4,
        leaseValue: "node-a:4",
      });
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");

      await expect(service.persistStateMachine("m1")).resolves.toBe("APPLIED");

      expect(redis.fencedStateSet).toHaveBeenCalledWith(
        "match:owner:m1",
        "match:fence:m1",
        "match:state:m1",
        "match:state-revision:m1",
        expect.objectContaining({
          leaseValue: "node-a:4",
          expectedFence: 4,
          expectedRevision: 0, // bootstrap
          nextRevision: 1,
        }),
      );
      // Blind write must NOT be used on the owned path.
      expect(redis.set).not.toHaveBeenCalledWith(
        "match:state:m1",
        expect.anything(),
        expect.anything(),
      );
    });

    it("returns RETRY and does not advance the revision when the CAS rejects", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 4,
        leaseValue: "node-a:4",
      });
      vi.mocked(redis.fencedStateSet).mockResolvedValue("RETRY");

      await expect(service.persistStateMachine("m1")).resolves.toBe("RETRY");

      // Next persist still uses expectedRevision 0 (not advanced past RETRY).
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");
      await service.persistStateMachine("m1");
      const lastCall = vi.mocked(redis.fencedStateSet).mock.calls.at(-1)!;
      expect(lastCall[4]).toMatchObject({
        expectedRevision: 0,
        nextRevision: 1,
      });
    });

    it("hydrates expectedRevision from Redis for a recovered owner with no local revision", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 7,
        leaseValue: "node-a:7",
      });
      // A restored owner's local revisions map is empty, but the persisted
      // revision is well past INITIAL. It must be read so the fenced CAS lines
      // up with the live revision instead of RETRYing forever against 0.
      vi.mocked(redis.get).mockResolvedValueOnce("5");
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");

      await service.persistStateMachine("m1");

      const lastCall = vi.mocked(redis.fencedStateSet).mock.calls.at(-1)!;
      expect(lastCall[4]).toMatchObject({
        expectedRevision: 5,
        nextRevision: 6,
      });
    });

    it("refuses to blind-write canonical state when this node does not own the match (fail closed to RETRY)", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue(undefined);

      // F7: a non-owner must NOT clobber match:state with an unfenced write.
      await expect(service.persistStateMachine("m1")).resolves.toBe("RETRY");
      expect(redis.fencedStateSet).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalledWith(
        "match:state:m1",
        expect.anything(),
        expect.anything(),
      );
    });

    it("permits a blind bootstrap write only when explicitly requested", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue(undefined);

      await expect(
        service.persistStateMachine("m1", { allowBlindBootstrap: true }),
      ).resolves.toBe("BLIND");
      expect(redis.fencedStateSet).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledWith(
        "match:state:m1",
        expect.any(String),
        86400,
      );
    });

    it("keeps cached state machine when blind bootstrap write fails", async () => {
      await loadMachine("m-boot-fail");
      const sm = await service.getStateMachine("m-boot-fail");
      expect(sm).toBeDefined();
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue(undefined);
      vi.mocked(redis.set).mockRejectedValueOnce(new Error("redis down"));

      await expect(
        service.persistStateMachine("m-boot-fail", {
          allowBlindBootstrap: true,
        }),
      ).rejects.toThrow("redis down");

      await expect(service.getStateMachine("m-boot-fail")).resolves.toBe(sm);
    });

    it("reloads the persisted revision when the ownership fence changes (new epoch)", async () => {
      await loadMachine("m1");
      // First persist under fence 4 → revision advances to 1, cached vs fence 4.
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 4,
        leaseValue: "node-a:4",
      });
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");
      await service.persistStateMachine("m1");
      expect(
        vi.mocked(redis.fencedStateSet).mock.calls.at(-1)![4],
      ).toMatchObject({
        expectedFence: 4,
        expectedRevision: 0,
        nextRevision: 1,
      });

      // Ownership moves to a NEW fence (takeover / handoff). The cached revision
      // is bound to fence 4 and must NOT be reused; the persisted revision (9) is
      // reloaded so the CAS lines up with the live revision instead of RETRYing.
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 8,
        leaseValue: "node-b:8",
      });
      vi.mocked(redis.get).mockResolvedValueOnce("9");
      await service.persistStateMachine("m1");
      expect(
        vi.mocked(redis.fencedStateSet).mock.calls.at(-1)![4],
      ).toMatchObject({
        expectedFence: 8,
        expectedRevision: 9,
        nextRevision: 10,
      });
    });

    it("serializes concurrent persists so the second observes the first's advanced revision", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 1,
        leaseValue: "node-a:1",
      });
      vi.mocked(redis.get).mockResolvedValue(null); // no persisted revision yet

      // A fenced CAS that enforces revision monotonicity, like the real Lua
      // script: APPLIED only when expectedRevision matches the live revision.
      let liveRevision = 0;
      vi.mocked(redis.fencedStateSet).mockImplementation(
        async (_o, _f, _s, _r, opts) => {
          if (opts.expectedRevision !== liveRevision) return "RETRY";
          liveRevision = opts.nextRevision;
          return "APPLIED";
        },
      );

      // Fire two persists concurrently. Without per-match serialization both
      // would read expectedRevision 0 and the loser's write would RETRY (drop).
      const [a, b] = await Promise.all([
        service.persistStateMachine("m1"),
        service.persistStateMachine("m1"),
      ]);

      expect(a).toBe("APPLIED");
      expect(b).toBe("APPLIED");
      expect(liveRevision).toBe(2);
    });

    it("returns BLIND when no state machine is loaded for the match", async () => {
      await expect(service.persistStateMachine("missing")).resolves.toBe(
        "BLIND",
      );
      expect(redis.fencedStateSet).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("defaults expectedRevision to 0 when the persisted revision is malformed", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 2,
        leaseValue: "node-a:2",
      });
      vi.mocked(redis.get).mockResolvedValueOnce("not-an-int");
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");

      await service.persistStateMachine("m1");

      expect(
        vi.mocked(redis.fencedStateSet).mock.calls.at(-1)![4],
      ).toMatchObject({
        expectedRevision: 0,
        nextRevision: 1,
      });
    });

    it("defaults expectedRevision to 0 when reading the revision throws", async () => {
      await loadMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 3,
        leaseValue: "node-a:3",
      });
      vi.mocked(redis.get).mockRejectedValueOnce(new Error("redis-down"));
      vi.mocked(redis.fencedStateSet).mockResolvedValue("APPLIED");

      await service.persistStateMachine("m1");

      expect(
        vi.mocked(redis.fencedStateSet).mock.calls.at(-1)![4],
      ).toMatchObject({
        expectedRevision: 0,
        nextRevision: 1,
      });
    });

    it("evicts cached state machine when fencedStateSet rejects so unconfirmed effects are not persisted on a later save", async () => {
      await loadMachine("m1");
      const sm = await service.getStateMachine("m1");
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        fence: 5,
        leaseValue: "node-a:5",
      });
      vi.mocked(redis.get).mockResolvedValueOnce(null);

      // Simulate valid playCard mutation in memory before persist fails.
      sm!.transition(MatchStatus.COUNTDOWN);
      sm!.transition(MatchStatus.ROUND_ACTIVE);
      sm!.startRound({
        id: "q1",
        content: "Q?",
        options: ["A", "B", "C", "D"],
        correctAnswer: "A",
        difficulty: "EASY",
      });
      const canonicalSnapshot = sm!.serialize();
      sm!.playCard("u1", "TN-2", 1, { kind: "SECOND_CHANCE" }, ["u1"], 1000);

      vi.mocked(redis.fencedStateSet).mockRejectedValueOnce(
        new Error("redis connection lost"),
      );

      await expect(service.persistStateMachine("m1")).rejects.toThrow(
        "redis connection lost",
      );

      // Cache must have been evicted before rejecting.
      expect(
        (
          service as unknown as {
            stateMachines: Map<string, MatchStateMachine>;
          }
        ).stateMachines.has("m1"),
      ).toBe(false);

      // Next getStateMachine reloads canonical state from Redis (no CARD_RESOLVED).
      vi.mocked(redis.get).mockResolvedValueOnce(canonicalSnapshot);
      const reloaded = await service.getStateMachine("m1");
      expect(reloaded?.getPlayedCards("u1").has("TN-2")).toBe(false);
      expect(
        reloaded?.getEventLog().some((e) => e.type === "CARD_RESOLVED"),
      ).toBe(false);
    });
  });

  describe("finishMatch fenced cleanup (B2c)", () => {
    const createAndOwn = async (
      snapshot: { fence: number; leaseValue: string } | undefined,
    ) => {
      const room = {
        id: "r1",
        players: [
          { user: { id: "u1", username: "A" } },
          { user: { id: "u2", username: "B" } },
        ],
      };
      vi.mocked(prisma.room.findUnique).mockResolvedValue(room as any);
      vi.mocked(prisma.match.create).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(prisma.matchPlayer.createMany).mockResolvedValue({
        count: 2,
      } as any);
      vi.mocked(prisma.room.update).mockResolvedValue({} as any);
      await service.createMatch("r1");
      vi.mocked(prisma.match.findUnique).mockResolvedValue({
        id: "m1",
        roomId: "r1",
      } as any);
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue(snapshot);
    };

    it("fences the state cleanup when this node still owns the match", async () => {
      await createAndOwn({ fence: 5, leaseValue: "node-a:5" });

      await service.finishMatch("m1", "u1", "r1");

      expect(redis.fencedStateDelete).toHaveBeenCalledWith(
        "match:owner:m1",
        "match:fence:m1",
        "match:state:m1",
        "match:state-revision:m1",
        {
          leaseValue: "node-a:5",
          expectedFence: 5,
          answerHashKey: "match:answers:m1",
        },
      );
      // The unfenced blind delete must NOT be used on the owned path.
      expect(redis.del).not.toHaveBeenCalledWith("match:state:m1");
    });

    it("force-deletes unconditionally on the admin / non-owner path (no snapshot)", async () => {
      await createAndOwn(undefined);

      await service.finishMatch("m1", null, "r1", true);

      expect(redis.fencedStateDelete).not.toHaveBeenCalled();
      expect(redis.del).toHaveBeenCalledWith("match:state:m1");
      expect(redis.del).toHaveBeenCalledWith("match:state-revision:m1");
    });

    it("leaves canonical state intact when fencedStateDelete is a no-op (ownership moved)", async () => {
      await createAndOwn({ fence: 5, leaseValue: "node-a:5" });
      vi.mocked(redis.fencedStateDelete).mockResolvedValueOnce(false);

      await service.finishMatch("m1", "u1", "r1");

      expect(redis.fencedStateDelete).toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalledWith("match:state:m1");
      expect(redis.del).not.toHaveBeenCalledWith("match:state-revision:m1");
    });
  });

  // ============================================================
  // Coverage gap fill — evictStateMachine + idempotent finish +
  // saveRoundAndAnswers pre-check branch.
  // ============================================================
  describe("coverage gaps", () => {
    it("evictStateMachine removes the cached state machine (snapshot-restore safety)", () => {
      // Pre-seed the in-memory cache.
      const fakeSm = { id: "m1" } as unknown as MatchStateMachine;
      (
        service as unknown as { stateMachines: Map<string, MatchStateMachine> }
      ).stateMachines.set("m1", fakeSm);

      service.evictStateMachine("m1");

      expect(
        (
          service as unknown as {
            stateMachines: Map<string, MatchStateMachine>;
          }
        ).stateMachines.has("m1"),
      ).toBe(false);
    });

    it("finishMatch returns the canonical row when a prior finish already won the race (count === 0)", async () => {
      // Default mock: updateMany returns { count: 1 }. Force the idempotent
      // guard by making this finish see count: 0.
      vi.mocked(prisma.match.updateMany).mockResolvedValueOnce({ count: 0 });
      const canonical = { id: "m1", winnerId: "u1", endedAt: new Date() };
      vi.mocked(prisma.match.findUnique).mockResolvedValueOnce(
        canonical as any,
      );
      const warnSpy = vi.spyOn(
        (service as unknown as { logger: { warn: typeof vi.fn } }).logger,
        "warn",
      );

      const result = await service.finishMatch("m1", "u1", "r1");

      expect(result).toEqual(canonical);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "finishMatch: match m1 was already FINISHED; treating this call as a no-op",
        ),
      );
    });

    it("finishMatch returns null on claim miss when returnNullOnClaimMiss is true", async () => {
      vi.mocked(prisma.match.updateMany).mockResolvedValueOnce({ count: 0 });
      vi.mocked(prisma.match.findUnique).mockResolvedValueOnce({
        id: "m1",
        winnerId: "u1",
        endedAt: new Date(),
      } as any);

      const result = await service.finishMatch("m1", null, "r1", true, true);

      expect(result).toBeNull();
    });

    it("saveRoundAndAnswers short-circuits when the pre-check finds the round already persisted", async () => {
      // The pre-check inside the transaction finds an existing round row,
      // so the function logs a warning and returns the existing row
      // without re-creating.
      vi.mocked(prisma.matchRound.findUnique).mockResolvedValueOnce({
        id: "round-existing",
      } as any);
      const warnSpy = vi.spyOn(
        (service as unknown as { logger: { warn: typeof vi.fn } }).logger,
        "warn",
      );

      const round = await service.saveRoundAndAnswers("m1", 2, "q2", [
        { userId: "u1", answer: "A", isCorrect: true, responseTimeMs: 100 },
      ]);

      expect(round).toEqual({ id: "round-existing" });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "saveRoundAndAnswers: round 2 for match m1 already persisted; treating as no-op",
        ),
      );
      // We must NOT have called create on the existing round.
      expect(prisma.matchRound.create).not.toHaveBeenCalled();
    });

    it("getRoomIdByMatchId logs warnings when Redis get/set fail and falls back to DB", async () => {
      const warnSpy = vi.spyOn((service as any).logger, "warn");
      vi.mocked(redis.get).mockRejectedValueOnce(new Error("redis get fail"));
      vi.mocked(prisma.match.findUnique).mockResolvedValueOnce({
        roomId: "r-db",
      } as any);
      vi.mocked(redis.set).mockRejectedValueOnce(new Error("redis set fail"));

      const roomId = await service.getRoomIdByMatchId("m-cache-err");

      expect(roomId).toBe("r-db");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to read match room cache for m-cache-err",
        ),
        expect.any(Error),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to set match room cache for m-cache-err",
        ),
        expect.any(Error),
      );
    });

    it("getMatch restores createdAt and round dates from cached payload and skips write when invalidation is pending", async () => {
      const createdAt = "2026-01-01T00:00:00.000Z";
      const roundStartedAt = "2026-01-01T00:01:00.000Z";
      vi.mocked(redis.mget).mockResolvedValueOnce([
        JSON.stringify({
          gen: "1",
          data: {
            id: "m-cached",
            status: "FINISHED",
            createdAt,
            startedAt: null,
            endedAt: null,
            rounds: [
              {
                id: "rnd-1",
                startedAt: roundStartedAt,
                endedAt: null,
              },
            ],
            answers: [],
          },
        }),
        "1",
      ]);

      const cached = await service.getMatch("m-cached");
      expect(cached.createdAt).toBeInstanceOf(Date);
      expect(cached.rounds[0].startedAt).toBeInstanceOf(Date);

      // Pending invalidation skips trySetCachedMatch
      (service as any).pendingGenerationInvalidations.add("m-pending");
      await (service as any).trySetCachedMatch("m-pending", "1", {
        id: "m-pending",
      });
      expect(redis.setIfGenMatches).not.toHaveBeenCalled();

      // Redis error in trySetCachedMatch is logged as warning
      const warnSpy = vi.spyOn((service as any).logger, "warn");
      vi.mocked(redis.setIfGenMatches).mockRejectedValueOnce(
        new Error("setIfGenMatches failed"),
      );
      await (service as any).trySetCachedMatch("m-set-err", "1", {
        id: "m-set-err",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to set match cache for m-set-err"),
        expect.any(Error),
      );
    });

    it("invalidateMatchGeneration cancels existing timer, retries, purges best-effort caches, and stops at max attempts", async () => {
      vi.useFakeTimers();
      try {
        const warnSpy = vi.spyOn((service as any).logger, "warn");
        const errorSpy = vi.spyOn((service as any).logger, "error");

        // Pre-seed a stale timer so invalidateMatchGeneration clears it.
        const staleTimer = setTimeout(() => {}, 10_000);
        (service as any).invalidationTimers.set("m-inv", staleTimer);

        // First call fails -> schedules retry; second call succeeds -> purges caches (swallowing errors).
        vi.mocked(redis.eval)
          .mockRejectedValueOnce(new Error("redis eval attempt 1 fail"))
          .mockResolvedValueOnce(2);
        vi.mocked(redis.del)
          .mockRejectedValueOnce(new Error("del match cache fail"))
          .mockRejectedValueOnce(new Error("del room cache fail"));

        await service.invalidateMatchGeneration("m-inv");
        expect(service.hasPendingGenerationInvalidation("m-inv")).toBe(true);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "failed to increment match cache generation for m-inv (attempt 1)",
          ),
          expect.any(Error),
        );

        await vi.advanceTimersByTimeAsync(150);
        expect(service.hasPendingGenerationInvalidation("m-inv")).toBe(false);
        expect(redis.del).toHaveBeenCalledWith("cache:match:v2:m-inv");
        expect(redis.del).toHaveBeenCalledWith("cache:match:room:m-inv");

        // Hit max attempts branch via executeGenerationInvalidation directly.
        (service as any).invalidationEpochs.set("m-max", 99);
        (service as any).pendingGenerationInvalidations.add("m-max");
        const maxTimer = setTimeout(() => {}, 10_000);
        (service as any).invalidationTimers.set("m-max", maxTimer);
        vi.mocked(redis.eval).mockRejectedValueOnce(
          new Error("permanent fail"),
        );
        await (service as any).executeGenerationInvalidation("m-max", 5, 99);

        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("exceeded max retry attempts"),
          expect.any(Error),
        );
        expect(service.hasPendingGenerationInvalidation("m-max")).toBe(false);

        // Stale timer callback returns early without calling eval again.
        const evalCallsBefore = vi.mocked(redis.eval).mock.calls.length;
        (service as any).invalidationEpochs.set("m-stale", 1);
        (service as any).scheduleInvalidationRetry("m-stale", 1, 1);
        (service as any).invalidationEpochs.set("m-stale", 2);
        await vi.advanceTimersByTimeAsync(150);
        expect(vi.mocked(redis.eval).mock.calls.length).toBe(evalCallsBefore);
      } finally {
        vi.useRealTimers();
      }
    });

    it("getMatchResults handles non-winner surviving all rounds and skips sorting when no placements exist", async () => {
      vi.mocked(prisma.match.findUnique).mockResolvedValueOnce({
        id: "m-res-1",
        winnerId: "u1",
        status: "FINISHED",
        rounds: [{ id: "rnd-1", roundNo: 1 }],
        answers: [
          {
            roundId: "rnd-1",
            userId: "u1",
            isCorrect: true,
            responseTimeMs: 100,
          },
          {
            roundId: "rnd-1",
            userId: "u2",
            isCorrect: true,
            responseTimeMs: 200,
          },
        ],
        players: [
          {
            userId: "u1",
            score: 100,
            eloBefore: 1000,
            eloAfter: 1010,
            eloDelta: 10,
            user: { id: "u1", username: "Alice", avatar: null },
          },
          {
            userId: "u2",
            score: 100,
            eloBefore: 1000,
            eloAfter: 990,
            eloDelta: -10,
            user: null,
          },
        ],
      } as any);

      const res = await service.getMatchResults("m-res-1");
      expect(res.players).toHaveLength(2);
      expect(res.players[1].user).toBeNull();
    });

    it("cleanupMatchRedisState logs warning for Error and non-Error when deleting read caches fails", async () => {
      const warnSpy = vi.spyOn((service as any).logger, "warn");
      vi.mocked(redis.del)
        .mockResolvedValueOnce(1) // stateKey
        .mockResolvedValueOnce(1) // revisionKey
        .mockResolvedValueOnce(1) // answerHashKey
        .mockRejectedValueOnce(new Error("cache del boom"));

      await (service as any).cleanupMatchRedisState("m-clean-1");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to delete Redis read caches for match m-clean-1: cache del boom",
        ),
      );

      vi.mocked(redis.del)
        .mockResolvedValueOnce(1) // stateKey
        .mockResolvedValueOnce(1) // revisionKey
        .mockResolvedValueOnce(1) // answerHashKey
        .mockRejectedValueOnce("non-error-cache-del" as any);

      await (service as any).cleanupMatchRedisState("m-clean-2");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to delete Redis read caches for match m-clean-2: non-error-cache-del",
        ),
      );
    });

    it("cleanupMatchRedisState preserves canonical state, revision, and read caches when preserveIfOwned is true and another node holds the lease", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(0);
      vi.mocked(redis.del).mockClear();

      await service.cleanupMatchRedisState("m-owned-by-b", {
        preserveIfOwned: true,
      });

      expect(redis.eval).toHaveBeenCalledWith(
        DELETE_MATCH_STATE_IF_UNOWNED_SCRIPT,
        [
          "match:owner:m-owned-by-b",
          "match:state:m-owned-by-b",
          "match:state-revision:m-owned-by-b",
          "match:answers:m-owned-by-b",
        ],
        [],
      );
      expect(redis.del).not.toHaveBeenCalled();
    });

    it("cleanupMatchRedisState deletes bootstrap state, revision, and read caches when preserveIfOwned is true and no owner lease exists", async () => {
      vi.mocked(redis.eval).mockResolvedValueOnce(1);
      vi.mocked(redis.del).mockClear();

      await service.cleanupMatchRedisState("m-unowned-orphan", {
        preserveIfOwned: true,
      });

      expect(redis.eval).toHaveBeenCalledWith(
        DELETE_MATCH_STATE_IF_UNOWNED_SCRIPT,
        [
          "match:owner:m-unowned-orphan",
          "match:state:m-unowned-orphan",
          "match:state-revision:m-unowned-orphan",
          "match:answers:m-unowned-orphan",
        ],
        [],
      );
      expect(redis.del).toHaveBeenCalledWith(matchCacheKey("m-unowned-orphan"));
      expect(redis.del).toHaveBeenCalledWith(
        matchRoomCacheKey("m-unowned-orphan"),
      );
    });

    it("extractEventLogSummaries ignores malformed ROUND_EVALUATED payloads", () => {
      const eliminatedRoundByUser = new Map<string, number>();
      (service as any).recordRoundEvaluated(
        { roundNo: "bad", eliminatedIds: ["u1"] },
        eliminatedRoundByUser,
      );
      (service as any).recordRoundEvaluated(
        { roundNo: 1, eliminatedIds: "not-an-array" },
        eliminatedRoundByUser,
      );
      expect(eliminatedRoundByUser.size).toBe(0);
    });
  });

  describe("incremental answer hash persistence & recovery", () => {
    const sampleAnswer = {
      playerId: "u1",
      answer: "A",
      isCorrect: true,
      responseTimeMs: 120,
      submittedAt: 1_000,
      submissionId: "sub-1",
    };

    function createActiveMatch(matchId: string) {
      const sm = new MatchStateMachine(matchId, "r1", [
        {
          id: "u1",
          name: "Alice",
          status: PlayerStatus.ACTIVE,
          score: 0,
          totalResponseTimeMs: 0,
          correctAnswers: 0,
          isOnline: true,
        },
      ]);
      sm.transition(MatchStatus.COUNTDOWN);
      sm.transition(MatchStatus.ROUND_ACTIVE);
      sm.startRound({
        id: "q1",
        content: "1+1?",
        options: ["2", "3", "4", "5"],
        correctAnswer: "2",
      });
      return sm;
    }

    it("returns BLIND when match state machine is not cached", async () => {
      await expect(
        service.persistIncrementalAnswer(
          "m-missing",
          1,
          "u1",
          sampleAnswer,
          false,
        ),
      ).resolves.toBe("BLIND");
      expect(redis.fencedAnswerHset).not.toHaveBeenCalled();
    });

    it("returns RETRY when no ownership snapshot exists", async () => {
      const sm = createActiveMatch("m-no-owner");
      (service as any).stateMachines.set("m-no-owner", sm);
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue(undefined);

      await expect(
        service.persistIncrementalAnswer(
          "m-no-owner",
          1,
          "u1",
          sampleAnswer,
          false,
        ),
      ).resolves.toBe("RETRY");
      expect(redis.fencedAnswerHset).not.toHaveBeenCalled();
    });

    it("persists incremental answer via fencedAnswerHset and handles APPLIED and RETRY", async () => {
      const sm = createActiveMatch("m-inc-1");
      (service as any).stateMachines.set("m-inc-1", sm);
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        leaseValue: "node-a:2",
        fence: 2,
      });

      vi.mocked(redis.fencedAnswerHset).mockResolvedValueOnce("APPLIED");
      await expect(
        service.persistIncrementalAnswer(
          "m-inc-1",
          1,
          "u1",
          sampleAnswer,
          true,
        ),
      ).resolves.toBe("APPLIED");
      expect(redis.fencedAnswerHset).toHaveBeenCalledWith(
        "match:owner:m-inc-1",
        "match:fence:m-inc-1",
        "match:state:m-inc-1",
        answerHashKey("m-inc-1"),
        expect.objectContaining({
          leaseValue: "node-a:2",
          expectedFence: 2,
          field: "1:u1",
          value: JSON.stringify({
            answer: sampleAnswer,
            secondChanceConsumed: true,
          }),
        }),
      );

      vi.mocked(redis.fencedAnswerHset).mockResolvedValueOnce("RETRY");
      await expect(
        service.persistIncrementalAnswer(
          "m-inc-1",
          1,
          "u1",
          sampleAnswer,
          false,
        ),
      ).resolves.toBe("RETRY");
      expect((service as any).stateMachines.has("m-inc-1")).toBe(false);
    });

    it("evicts state machine and rethrows when fencedAnswerHset fails", async () => {
      const sm = createActiveMatch("m-inc-err");
      (service as any).stateMachines.set("m-inc-err", sm);
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValue({
        leaseValue: "node-a:2",
        fence: 2,
      });
      vi.mocked(redis.fencedAnswerHset).mockRejectedValueOnce(
        new Error("redis unavailable"),
      );

      await expect(
        service.persistIncrementalAnswer(
          "m-inc-err",
          1,
          "u1",
          sampleAnswer,
          false,
        ),
      ).rejects.toThrow("redis unavailable");
      expect((service as any).stateMachines.has("m-inc-err")).toBe(false);
    });

    it("recovers uncommitted incremental answers in getStateMachine and handles malformed hash entries", async () => {
      const sm = createActiveMatch("m-rec-hash");
      const snapshotJson = sm.serialize();
      vi.mocked(redis.get).mockResolvedValueOnce(snapshotJson);
      vi.mocked(redis.hgetall).mockResolvedValueOnce({
        badfield: JSON.stringify({ answer: sampleAnswer }),
        "abc:u1": JSON.stringify({ answer: sampleAnswer }),
        "2:u1": JSON.stringify({ answer: sampleAnswer }),
        "1:": JSON.stringify({ answer: sampleAnswer }),
        "1:u-no-ans": JSON.stringify({ secondChanceConsumed: true }),
        "1:u-bad-json": "{not-json",
        "1:u1": JSON.stringify({
          answer: sampleAnswer,
          secondChanceConsumed: true,
        }),
      });

      const restored = await service.getStateMachine("m-rec-hash");
      expect(restored).toBeDefined();
      expect(restored?.getCurrentRound()?.answers.get("u1")).toEqual(
        sampleAnswer,
      );
    });

    it("propagates hgetall errors so recovery retries instead of caching incomplete state", async () => {
      const sm = createActiveMatch("m-hgetall-fail");
      const snapshotJson = sm.serialize();

      vi.mocked(redis.get).mockResolvedValueOnce(snapshotJson);
      vi.mocked(redis.hgetall).mockRejectedValueOnce(new Error("hgetall err"));
      await expect(service.getStateMachine("m-hgetall-fail")).rejects.toThrow(
        "hgetall err",
      );
      expect((service as any).stateMachines.has("m-hgetall-fail")).toBe(false);

      vi.mocked(redis.get).mockResolvedValueOnce(snapshotJson);
      vi.mocked(redis.hgetall).mockRejectedValueOnce("non-error string");
      await expect(service.getStateMachine("m-hgetall-nonerr")).rejects.toBe(
        "non-error string",
      );
      expect((service as any).stateMachines.has("m-hgetall-nonerr")).toBe(
        false,
      );

      // Test hgetall unavailable branch
      const origHgetall = redis.hgetall;
      (redis as unknown as { hgetall?: unknown }).hgetall = undefined;
      vi.mocked(redis.get).mockResolvedValueOnce(snapshotJson);
      const restoredNoFn = await service.getStateMachine("m-hgetall-none");
      expect(restoredNoFn).toBeDefined();
      redis.hgetall = origHgetall;

      // Test null/non-object rawAnswerHash guard directly
      (service as any).applyRecoveredIncrementalAnswers("m-null", sm, null);

      // Test non-Error thrown during applyRecoveredRoundAnswer logging path
      const parseSpy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
        throw "parse-non-error";
      });
      (service as any).applyRecoveredIncrementalAnswers("m-non-err", sm, {
        "1:u1": "raw",
      });
      parseSpy.mockRestore();
    });

    it("deletes corrupted snapshot and answerHashKey via fencedStateDelete only on the owner", async () => {
      // Non-owner must not delete canonical state or answer hash unconditionally.
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValueOnce(
        undefined,
      );
      vi.mocked(redis.get).mockResolvedValueOnce("{corrupt-json");
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      vi.mocked(redis.del).mockClear();
      vi.mocked(redis.fencedStateDelete).mockClear();

      await expect(
        service.getStateMachine("m-corrupt-non-owner"),
      ).resolves.toBeUndefined();
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.fencedStateDelete).not.toHaveBeenCalled();

      // Owner deletes state + answer hash atomically via fenced Lua CAS.
      vi.mocked(matchOwnership.getOwnershipSnapshot).mockReturnValueOnce({
        leaseValue: "node-a:3",
        fence: 3,
      });
      vi.mocked(redis.get).mockResolvedValueOnce("{corrupt-json");
      vi.mocked(redis.hgetall).mockResolvedValueOnce({});
      vi.mocked(redis.del).mockClear();
      vi.mocked(redis.fencedStateDelete).mockClear();

      await expect(
        service.getStateMachine("m-corrupt"),
      ).resolves.toBeUndefined();
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.fencedStateDelete).toHaveBeenCalledWith(
        "match:owner:m-corrupt",
        "match:fence:m-corrupt",
        "match:state:m-corrupt",
        "match:state-revision:m-corrupt",
        {
          leaseValue: "node-a:3",
          expectedFence: 3,
          answerHashKey: answerHashKey("m-corrupt"),
        },
      );
    });

    it("uses atomic getStateWithAnswers when available and propagates read failures", async () => {
      const sm = createActiveMatch("m-atomic-read");
      const snapshotJson = sm.serialize();
      const getStateWithAnswers = vi.fn().mockResolvedValueOnce({
        json: snapshotJson,
        rawAnswerHash: {
          "1:u1": JSON.stringify({
            answer: sampleAnswer,
            secondChanceConsumed: false,
          }),
        },
      });
      (
        redis as unknown as {
          getStateWithAnswers?: typeof getStateWithAnswers;
        }
      ).getStateWithAnswers = getStateWithAnswers;
      vi.mocked(redis.get).mockClear();
      vi.mocked(redis.hgetall).mockClear();

      const restored = await service.getStateMachine("m-atomic-read");
      expect(getStateWithAnswers).toHaveBeenCalledWith(
        "match:state:m-atomic-read",
        answerHashKey("m-atomic-read"),
      );
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.hgetall).not.toHaveBeenCalled();
      expect(restored?.getCurrentRound()?.answers.get("u1")).toEqual(
        sampleAnswer,
      );

      getStateWithAnswers.mockRejectedValueOnce(new Error("lua read failed"));
      await expect(
        service.getStateMachine("m-atomic-read-fail"),
      ).rejects.toThrow("lua read failed");
      expect((service as any).stateMachines.has("m-atomic-read-fail")).toBe(
        false,
      );

      delete (
        redis as unknown as {
          getStateWithAnswers?: typeof getStateWithAnswers;
        }
      ).getStateWithAnswers;
    });
  });
});

import {
  GameLoopService,
  MatchDisbandDeferredError,
} from "./game-loop.service";
import { LobbyCountdownService } from "./lobby-countdown.service";
import { MatchService } from "./match.service";
import { QuestionService } from "../question/question.service";
import { RoomStatus, ServerEvent, ErrorCode, RoomError } from "@arena/shared";
import { Server } from "socket.io";
import { vi, beforeEach, it, expect, describe } from "vitest";
import { RoomService } from "../room/room.service";
import { createMockRedisService } from "./redis.mock";

// B3 fix: GameLoopService now takes a `PrismaService` so it can open
// a `SELECT ... FOR UPDATE` transaction inside `launchRoomMatch`.
// Tests construct the service directly (no Nest DI), so we provide a
// minimal mock here. The default implementation makes
// `tx.$queryRaw` return a sensible "room exists, launchable" row
// so the existing launchRoomMatch tests pass without per-test
// setup. B3-specific tests override `__tx.$queryRaw` to drive the
// race scenarios (e.g. set `currentMatchId` to simulate a losing
// race).
function createMockPrismaService() {
  const txStub = {
    $queryRaw: vi
      .fn()
      .mockResolvedValue([
        { id: "r1", status: RoomStatus.WAITING, currentMatchId: null },
      ]),
    room: {
      update: vi.fn().mockResolvedValue({}),
    },
  };
  return {
    $transaction: vi
      .fn()
      .mockImplementation(
        async <T>(fn: (tx: typeof txStub) => Promise<T>): Promise<T> => {
          return fn(txStub);
        },
      ),
    $queryRaw: vi.fn().mockResolvedValue([]),
    match: {
      delete: vi.fn().mockResolvedValue({}),
    },
    // Tests that need to drive the tx client pull this out.
    __tx: txStub,
  };
}

// GameLoopService owns room-launch orchestration only (setServer,
// forceStartRoomMatch, the private launchRoomMatch Prisma
// row-lock/transaction, stopRoomRuntime, emitRoomTerminated, and
// constructor wiring). The timer-driven match loop lives in
// MatchRoundRunner (see match-round-runner.spec.ts) and the lobby
// countdown lifecycle lives in LobbyCountdownService (see
// lobby-countdown.service.spec.ts) — this file's mocks are kept
// minimal to what GameLoopService's constructor actually needs.
describe("GameLoopService", () => {
  let service: GameLoopService;
  let lobbyCountdown: LobbyCountdownService;
  let matchService: MatchService;
  let questionService: QuestionService;
  let roomService: RoomService;
  let mockServer: Server;

  beforeEach(() => {
    // launchRoomMatch calls matchService.createMatch directly; each
    // test that needs it assigns a fresh vi.fn() (matching the
    // pattern used throughout this file).
    matchService = {
      evictStateMachine: vi.fn(),
      cleanupMatchRedisState: vi.fn().mockResolvedValue(undefined),
    } as unknown as MatchService;

    questionService = {} as unknown as QuestionService;

    roomService = {
      getRoom: vi.fn().mockResolvedValue({
        id: "room-1",
        type: "PUBLIC",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      }),
      updateRoomStatus: vi.fn().mockResolvedValue({}),
    } as unknown as RoomService;

    mockServer = {
      to: vi.fn().mockReturnValue({ emit: vi.fn() }),
    } as unknown as Server;

    const redis = createMockRedisService() as any;
    lobbyCountdown = new LobbyCountdownService(roomService, redis);
    service = new GameLoopService(
      matchService,
      questionService,
      roomService,
      createMockPrismaService() as any,
      lobbyCountdown,
      createMockMatchOwnership() as any,
      createMockMatchCommand() as any,
      redis,
    );
  });

  // The admin kill-switch tests (stopRoomRuntime / emitRoomTerminated)
  // build a fresh GameLoopService per test so they can assert on a
  // dedicated LobbyCountdownService + redis multi() spy without
  // disturbing the shared `service`/`lobbyCountdown` from beforeEach.
  function buildService() {
    const redis = createMockRedisService() as any;
    const multiSpy = vi.fn(() => ({
      set: () => ({ sadd: () => ({ exec: () => Promise.resolve([]) }) }),
      del: () => ({ srem: () => ({ exec: () => Promise.resolve([]) }) }),
      sadd: () => ({ exec: () => Promise.resolve([]) }),
      srem: () => ({ exec: () => Promise.resolve([]) }),
      exec: () => Promise.resolve([]),
    }));
    vi.spyOn(redis.getClient(), "multi").mockImplementation(
      multiSpy as unknown as () => unknown,
    );
    const svc = new GameLoopService(
      matchService,
      questionService,
      roomService,
      createMockPrismaService() as any,
      new LobbyCountdownService(roomService, redis),
      createMockMatchOwnership() as any,
      createMockMatchCommand() as any,
      redis,
    );
    return { svc, redis, multiSpy };
  }

  // B2b: minimal MatchOwnershipService stub. acquireOnLaunch defaults to
  // success so launches proceed; release is a no-op resolve.
  function createMockMatchOwnership() {
    return {
      acquireOnLaunch: vi.fn().mockResolvedValue(true),
      acquireForOrphanDisband: vi.fn().mockResolvedValue("held"),
      release: vi.fn().mockResolvedValue(undefined),
      handoffForRecovery: vi.fn().mockResolvedValue(undefined),
      getOwnedMatchIds: vi.fn().mockReturnValue([]),
      isOwner: vi.fn().mockReturnValue(true),
      getLeaseValue: vi.fn().mockReturnValue(undefined),
      // B2c additions.
      setRoundRunner: vi.fn(),
      assertOwnership: vi.fn().mockResolvedValue(true),
      getOwnershipSnapshot: vi
        .fn()
        .mockReturnValue({ fence: 1, leaseValue: "node-a:1" }),
      currentFence: vi.fn().mockReturnValue(null),
      computeMaxSkew: vi.fn().mockResolvedValue(0),
      // B3b additions (boot/orphan recovery wiring).
      setRecoveryDeps: vi.fn(),
      setServer: vi.fn(),
    };
  }

  // B4a/B4b: minimal MatchCommandService stub.
  function createMockMatchCommand() {
    return {
      setSideEffects: vi.fn(),
      setDispatcher: vi.fn(),
      registerMatch: vi.fn().mockResolvedValue(undefined),
      deregisterMatch: vi.fn(),
      disposeStream: vi.fn().mockResolvedValue(undefined),
      forward: vi.fn().mockResolvedValue(undefined),
      getNodeId: vi.fn().mockReturnValue("node-a"),
    };
  }

  describe("forceStartRoomMatch", () => {
    it("delegates to launchRoomMatch with isAutoStart=false", async () => {
      const launchSpy = vi
        .spyOn(service as any, "launchRoomMatch")
        .mockResolvedValue({ id: "m1" });

      const result = await service.forceStartRoomMatch("r1", mockServer);

      expect(launchSpy).toHaveBeenCalledWith("r1", mockServer, {
        isAutoStart: false,
      });
      expect(result).toEqual({ id: "m1" });
    });
  });

  describe("launchRoomMatch", () => {
    it("throws ROOM_ALREADY_STARTED when the room is in a non-launchable status", async () => {
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.IN_GAME,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });
    });

    it("throws NOT_ENOUGH_PLAYERS and emits ROOM_COUNTDOWN_CANCELLED when autoStart && below MIN", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.COUNTDOWN,
        players: [{ userId: "p1" }], // below MIN
      } as any);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: true,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_ENOUGH_PLAYERS });

      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.ROOM_COUNTDOWN_CANCELLED,
        expect.objectContaining({
          roomId: "r1",
          reason: "NOT_ENOUGH_PLAYERS",
        }),
      );
      // room was reset to WAITING
      expect(roomService.updateRoomStatus).toHaveBeenCalledWith(
        "r1",
        RoomStatus.WAITING,
      );
    });

    it("throws NOT_ENOUGH_PLAYERS WITHOUT emitting a cancel event when NOT autoStart && below MIN", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        players: [{ userId: "p1" }], // below MIN
      } as any);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_ENOUGH_PLAYERS });

      // No countdown cancelled event should be emitted on a manual
      // forceStart with too few players (room was already WAITING)
      const cancelEmits = emitSpy.mock.calls.filter(
        (call) => call[0] === ServerEvent.ROOM_COUNTDOWN_CANCELLED,
      );
      expect(cancelEmits).toHaveLength(0);
    });

    it("clears an existing countdown from the lobby before proceeding", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      // Seed an active countdown
      (service as any).lobbyCountdown.lobbyCountdowns.set("r1", {
        timer: setTimeout(() => undefined, 100),
        countdownEndsAt: Date.now() + 5000,
      });
      vi.mocked(roomService.getRoom)
        .mockResolvedValueOnce({
          id: "r1",
          status: RoomStatus.COUNTDOWN,
          currentMatchId: null,
          players: [{ userId: "p1" }, { userId: "p2" }],
        } as any)
        .mockResolvedValueOnce({
          id: "r1",
          status: RoomStatus.COUNTDOWN,
          currentMatchId: null,
          players: [{ userId: "p1" }, { userId: "p2" }],
        } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });
      // Stub startMatchLoop to avoid the full round loop
      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockResolvedValue(undefined);

      await (service as any).launchRoomMatch("r1", mockServer, {
        isAutoStart: true,
      });

      expect((service as any).lobbyCountdown.lobbyCountdowns.has("r1")).toBe(
        false,
      );
    });

    it("happy path: updates status to STARTING, creates the match, and starts the loop", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });
      const startLoopSpy = vi
        .spyOn((service as any).roundRunner, "startMatchLoop")
        .mockResolvedValue(undefined);

      // B3 fix: launchRoomMatch now uses `prisma.$transaction` with
      // a `SELECT ... FOR UPDATE` for the atomic guard. The default
      // mock (see `createMockPrismaService`) returns a valid room
      // row, which lets the transaction commit and `createMatch`
      // run as before.
      const prisma = (service as any).prisma;
      const txUpdateSpy = vi.spyOn(prisma.__tx.room, "update");

      const match = await (service as any).launchRoomMatch("r1", mockServer, {
        isAutoStart: false,
      });

      expect(match).toEqual({ id: "m1" });
      // B3 fix: the STARTING transition is now performed inside
      // the transaction (tx.room.update) so a concurrent caller
      // racing on the same roomId is rejected by the lock. The
      // old `roomService.updateRoomStatus(r1, STARTING)` call is
      // no longer made for the launch transition; that path now
      // only runs in the rollback branch below.
      expect(txUpdateSpy).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { status: RoomStatus.STARTING },
        select: { code: true },
      });
      expect(emitSpy).toHaveBeenCalledWith(
        ServerEvent.MATCH_STARTING,
        expect.objectContaining({ matchId: "m1", roomId: "r1" }),
      );
      expect(startLoopSpy).toHaveBeenCalledWith("m1", "r1", mockServer);
    });

    it("rolls back to WAITING and re-broadcasts ROOM_STATUS_UPDATED if createMatch throws", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockRejectedValue(new Error("db boom"));

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("db boom");

      // B3 fix: after the transaction commits (status=STARTING)
      // and createMatch throws, we revert the room status to
      // WAITING via the existing rollback path. The revert
      // itself still uses `roomService.updateRoomStatus` so the
      // existing assertion continues to hold.
      expect(roomService.updateRoomStatus).toHaveBeenLastCalledWith(
        "r1",
        RoomStatus.WAITING,
        null,
      );
      const rollback = emitSpy.mock.calls.find(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollback).toBeDefined();
    });

    // B3 fix: the old test asserted the "re-fetched room is no
    // longer launchable" race via `roomService.getRoom`. With the
    // `SELECT ... FOR UPDATE` transaction, the launchability
    // check happens inside the transaction against the locked
    // row. This new test overrides `tx.$queryRaw` to return a
    // row that is no longer launchable, asserting the
    // `ROOM_ALREADY_STARTED` path is still taken.
    it("B3: throws ROOM_ALREADY_STARTED when the locked row is no longer launchable (race)", async () => {
      const prisma = (service as any).prisma;
      // Simulate the case where, by the time we acquire the
      // FOR UPDATE lock, the room has already been transitioned
      // to STARTING by a previous launch.
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.STARTING,
          currentMatchId: null,
        },
      ]);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });
    });

    // B3 fix: same race, but the room still shows WAITING in the
    // outer fetch yet the previous launcher already set
    // `currentMatchId`. The transaction's currentMatchId check
    // catches this even though the status check would have passed.
    it("B3: throws ROOM_ALREADY_STARTED when the locked row has a non-null currentMatchId (race)", async () => {
      const prisma = (service as any).prisma;
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.WAITING,
          currentMatchId: "m-already-running",
        },
      ]);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });
    });

    // B3 fix: the FOR UPDATE row is missing (room was deleted
    // between outer read and lock acquisition). The transaction
    // throws ROOM_NOT_FOUND so the caller gets a typed error.
    it("B3: throws ROOM_NOT_FOUND when the FOR UPDATE row is missing", async () => {
      const prisma = (service as any).prisma;
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([]);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_NOT_FOUND });
    });

    it("throws NOT_ROOM_HOST when host transferred before FOR UPDATE lock acquisition", async () => {
      const prisma = (service as any).prisma;
      matchService.createMatch = vi.fn();
      vi.spyOn(roomService, "getRoom").mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        hostId: "host-old",
        currentMatchId: null,
        players: [{ userId: "host-old" }, { userId: "host-new" }],
      } as any);
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.WAITING,
          currentMatchId: null,
          hostId: "host-new",
        },
      ]);

      await expect(
        service.forceStartRoomMatch("r1", mockServer, {
          expectedHostId: "host-old",
        }),
      ).rejects.toMatchObject({ code: ErrorCode.NOT_ROOM_HOST });
      expect(matchService.createMatch).not.toHaveBeenCalled();
      expect(roomService.updateRoomStatus).not.toHaveBeenCalled();
    });

    // B3 race-lost guard (finding from code review, 2026-06-14):
    // when the inner `tx.$queryRaw FOR UPDATE` throws
    // `ROOM_ALREADY_STARTED` (lock holder saw a non-WAITING/
    // COUNTDOWN status or a non-null `currentMatchId`),
    // another thread has already validly acquired the room
    // lock and set `status = STARTING` (or further) in their
    // own transaction. The previous unconditional rollback
    // in the outer `catch` would overwrite the winner's
    // `STARTING` with `WAITING` + emit
    // `ROOM_STATUS_UPDATED {WAITING}` to every connected
    // client — corrupting the winner's state and confusing
    // all spectators/players in the room channel.
    //
    // The new guard detects the race-lost error and skips
    // BOTH the revert AND the emit. Only the original
    // `ROOM_ALREADY_STARTED` error is propagated to the
    // caller (admin tooling / host force-start / auto-start
    // timer) so they can report "someone else got there
    // first" without us silently destroying the winner.
    it("B3 race-lost: does NOT revert room status when the lock-holder reports ROOM_ALREADY_STARTED", async () => {
      const prisma = (service as any).prisma;
      // Simulate the case where, by the time we acquired the
      // FOR UPDATE lock, the room's status had already moved
      // out of the launchable range (e.g. another thread set
      // `status = STARTING` in their transaction and committed
      // before our lock was released).
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.STARTING,
          currentMatchId: null,
        },
      ]);
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });

      // CRITICAL: no revert of the room status to WAITING.
      // The winning thread's STARTING state is preserved.
      expect(updateRoomStatusSpy).not.toHaveBeenCalled();
      // CRITICAL: no `ROOM_STATUS_UPDATED` broadcast. We
      // must not announce a state that the winning thread
      // didn't author.
      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollbackEmits).toHaveLength(0);
    });

    // Same race-lost guard for the inner `createMatch` catch
    // (defense-in-depth — `createMatch` currently doesn't
    // throw `ROOM_ALREADY_STARTED` directly, but if a future
    // refactor routes the FOR UPDATE check through it, the
    // same protection must apply).
    it("B3 race-lost (createMatch): does NOT revert room status when createMatch throws ROOM_ALREADY_STARTED", async () => {
      // The transaction guard passes (room is launchable), so
      // we reach `createMatch`. `createMatch` then throws the
      // race-lost error directly (e.g. a future refactor that
      // moves the FOR UPDATE check inside `createMatch`).
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      // The matchService mock from beforeEach has no
      // `createMatch` field; tests that need it attach a
      // vi.fn() to the object (matching the pattern used
      // elsewhere in this file). The vi.fn() exposes
      // `mockRejectedValueOnce` for the race-lost assertion.
      (matchService.createMatch as any) = vi
        .fn()
        .mockRejectedValueOnce(new RoomError(ErrorCode.ROOM_ALREADY_STARTED));
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });

      // The winning thread's STARTING/IN_GAME state must
      // NOT be clobbered.
      expect(updateRoomStatusSpy).not.toHaveBeenCalled();
      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollbackEmits).toHaveLength(0);
    });

    // The B3 cleanup's inner createError catch wraps the
    // revert in a nested try/catch (lines 625-630). If
    // `createMatch` throws AND `roomService.updateRoomStatus`
    // (the revert) also throws, we hit the nested
    // `catch (revertError)` branch and log a fallback error.
    // This is a rare double-failure (DB down + Redis down at
    // the same time) but the test pins the logging path so a
    // future refactor can't drop the fallback silently.
    it("B3 nested cleanup: logs the secondary error when both createMatch AND the revert throw", async () => {
      // Default mock makes the FOR UPDATE pass (valid launchable
      // row). createMatch then throws a non-race error.
      (matchService.createMatch as any) = vi
        .fn()
        .mockRejectedValueOnce(new Error("primary failure: DB down"));
      // The revert path itself also throws. This is the
      // double-failure scenario.
      vi.mocked(roomService.updateRoomStatus).mockRejectedValueOnce(
        new Error("revert failure: DB still down"),
      );
      const errorSpy = vi.spyOn((service as any).logger, "error");

      // We expect the original `createError` to be rethrown.
      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("primary failure: DB down");

      // The nested catch (revertError) must have logged the
      // fallback message. We assert the message substring so a
      // future wording change in the log doesn't break the
      // test, but the structural property (the error log fired)
      // is pinned.
      const revertLogCall = errorSpy.mock.calls.find((call) =>
        String(call[0]).includes("Failed to revert Room r1 status to WAITING"),
      );
      expect(revertLogCall).toBeDefined();
    });

    it("B3 nested cleanup: logs the secondary error when both createMatch AND the revert throw a non-Error object", async () => {
      (matchService.createMatch as any) = vi
        .fn()
        .mockRejectedValueOnce(new Error("primary failure: DB down"));
      vi.mocked(roomService.updateRoomStatus).mockRejectedValueOnce(
        "revert failure string",
      );
      const errorSpy = vi.spyOn((service as any).logger, "error");

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("primary failure: DB down");

      const revertLogCall = errorSpy.mock.calls.find((call) =>
        String(call[0]).includes("Failed to revert Room r1 status to WAITING"),
      );
      expect(revertLogCall).toBeDefined();
      expect(revertLogCall?.[1]).toBeUndefined();
    });

    it("reverts room status and deletes orphaned match when startMatchLoop throws an error", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });

      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockRejectedValueOnce(new Error("startMatchLoop failed"));

      const prisma = (service as any).prisma;
      const matchDeleteSpy = vi.spyOn(prisma.match, "delete");
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("startMatchLoop failed");

      // Should clean up the orphaned match
      expect(matchDeleteSpy).toHaveBeenCalledWith({
        where: { id: "m1" },
      });

      // Should revert the room status to WAITING
      expect(updateRoomStatusSpy).toHaveBeenCalledWith(
        "r1",
        RoomStatus.WAITING,
        null,
      );

      // Should emit ROOM_STATUS_UPDATED with WAITING and null match ID
      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus ===
            RoomStatus.WAITING &&
          (call[1] as { currentMatchId: string | null }).currentMatchId ===
            null,
      );
      expect(rollbackEmits).toHaveLength(1);
    });

    it("launchRoomMatch throws ROOM_ALREADY_STARTED when the re-fetched room is no longer launchable (race)", async () => {
      // B3 fix: the previous version of this test drove the race
      // via a second `roomService.getRoom` call. The new code
      // reads the launchable status inside the
      // `SELECT ... FOR UPDATE` transaction, so we drive the race
      // by returning an IN_GAME row from `tx.$queryRaw`.
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });
      const prisma = (service as any).prisma;
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.IN_GAME,
          currentMatchId: "m-existing",
        },
      ]);
      (matchService.createMatch as any) = vi.fn();

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });

      // createMatch must NOT be called — the FOR UPDATE guard
      // prevents a double-start.
      expect(matchService.createMatch).not.toHaveBeenCalled();
      // B3 race-lost guard (code review 2026-06-14): the
      // winning thread has already set `status = STARTING` /
      // `IN_GAME` in their own transaction. We MUST NOT
      // overwrite that with `WAITING` — that would clobber
      // the winner's state and confuse every connected
      // client. The old "rollback to WAITING" expectation is
      // intentionally removed.
      expect(roomService.updateRoomStatus).not.toHaveBeenCalled();
    });
  });

  describe("Admin kill-switch helpers (PR #47)", () => {
    // ---- stopRoomRuntime ----
    describe("forceFinishMatchForDisband", () => {
      it("cancels timers, transitions SM to FINISHED with event log, and finishMatch with admin flag", async () => {
        const { svc } = buildService();
        const finishMatch = vi.fn().mockResolvedValue({});
        const persistStateMachine = vi.fn().mockResolvedValue("APPLIED");
        const canTransition = vi.fn().mockReturnValue(true);
        const transition = vi.fn();
        const finishMatchSm = vi.fn();
        const getState = vi.fn().mockReturnValue({ status: "ROUND_ACTIVE" });
        matchService.finishMatch = finishMatch;
        matchService.persistStateMachine = persistStateMachine;
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition,
          transition,
          finishMatch: finishMatchSm,
          getState,
        });

        (svc as any).roundRunner.timers.initUsedQuestions("m-disband");
        (svc as any).roundRunner.timers.addTimer(
          "m-disband",
          setTimeout(() => undefined, 100),
        );

        await svc.forceFinishMatchForDisband("m-disband", "r-disband");

        expect((svc as any).roundRunner.timers.hasTimers("m-disband")).toBe(
          false,
        );
        expect(canTransition).toHaveBeenCalledWith("FINISHED");
        expect(transition).toHaveBeenCalledWith("FINISHED");
        expect(finishMatchSm).toHaveBeenCalledWith({
          adminTermination: true,
        });
        expect(persistStateMachine).toHaveBeenCalledWith("m-disband");
        expect(finishMatch).toHaveBeenCalledWith(
          "m-disband",
          null,
          "r-disband",
          true,
          true,
        );
      });

      it("still calls finishMatch when no state machine is present", async () => {
        const { svc } = buildService();
        const finishMatch = vi.fn().mockResolvedValue({});
        matchService.finishMatch = finishMatch;
        matchService.getStateMachine = vi.fn().mockResolvedValue(null);

        await svc.forceFinishMatchForDisband("m-gone", "r-gone");

        expect(finishMatch).toHaveBeenCalledWith(
          "m-gone",
          null,
          "r-gone",
          true,
          true,
        );
      });

      it("awaits the in-flight natural finish and returns null when isMatchFinishing is true (B1.1 race guard)", async () => {
        // Regression test: forceFinishMatchForDisband must await the
        // in-flight finishMatchLoop and return null so the caller does
        // NOT emit a duplicate MATCH_FINISHED. Without the B1.1 guard
        // both callers would persist + broadcast, producing two events.
        const { svc } = buildService();
        (svc as any).prisma.match.findUnique = vi
          .fn()
          .mockResolvedValue({ status: "FINISHED" });
        matchService.finishMatch = vi.fn();
        matchService.getStateMachine = vi.fn();

        // Simulate "a natural finish is already running"
        let resolveFinish!: () => void;
        const finishPromise = new Promise<void>((r) => {
          resolveFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-race");
        runner.timers.registerFinishPromise("m-race", finishPromise);

        // Call forceFinishMatchForDisband — must wait, then return null
        const result = svc.forceFinishMatchForDisband("m-race", "r-race");

        // Let one microtask tick pass; the in-flight promise is still pending
        await Promise.resolve();
        expect((svc as any).matchOwnership.release).not.toHaveBeenCalled();
        // Resolve the in-flight finish
        resolveFinish();
        expect(await result).toBeNull();

        // finishMatch must NOT have been called (the natural finish owns the emission)
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchService.getStateMachine).not.toHaveBeenCalled();
      });

      it("hands off lease (preserving match:active), cancels runtime bookkeeping, and deregisters match before handoff when awaitFinish rejects", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const order: string[] = [];
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 1,
          leaseValue: "lease-1",
        });
        ownership.handoffForRecovery.mockImplementation(async () => {
          order.push("handoffForRecovery");
        });
        matchCommand.deregisterMatch.mockImplementation(() => {
          order.push("deregisterMatch");
        });
        let rejectFinish!: (err: Error) => void;
        const finishPromise = new Promise<void>((_, r) => {
          rejectFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-fail");
        runner.timers.registerFinishPromise("m-fail", finishPromise);
        runner.timers.markQuestionUsed("m-fail", "q-1");
        runner.timers.setExpectedAnswers("m-fail", 4);
        runner.timers.beginRuntime("m-fail");

        const result = svc.forceFinishMatchForDisband("m-fail", "r-fail");
        rejectFinish(new Error("db write failed"));

        await expect(result).rejects.toThrow("db write failed");
        expect(runner.timers.getUsedQuestions("m-fail")).toBeUndefined();
        expect(runner.timers.getExpectedAnswers("m-fail")).toBe(0);
        expect(runner.timers.getRuntimeGeneration("m-fail")).toBe(0);
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m-fail");
        expect(ownership.handoffForRecovery).toHaveBeenCalledWith("m-fail");
        expect(ownership.release).not.toHaveBeenCalled();
        expect(order).toEqual(["deregisterMatch", "handoffForRecovery"]);
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
      });

      it("deregisters local consumer without releasing lease or disposing stream when snapshot is undefined after awaitFinish", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        (svc as any).prisma.match.findUnique = vi
          .fn()
          .mockResolvedValue({ status: "FINISHED" });
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 1, leaseValue: "lease-lost" })
          .mockReturnValueOnce(undefined);

        let resolveFinish!: () => void;
        const finishPromise = new Promise<void>((r) => {
          resolveFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-lost-ok");
        runner.timers.registerFinishPromise("m-lost-ok", finishPromise);

        const okTask = svc.forceFinishMatchForDisband("m-lost-ok", "r-1");
        resolveFinish();
        expect(await okTask).toBeNull();
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect((svc as any).matchCommand.deregisterMatch).toHaveBeenCalledWith(
          "m-lost-ok",
        );
        expect((svc as any).matchCommand.disposeStream).not.toHaveBeenCalled();

        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 2, leaseValue: "lease-lost-2" })
          .mockReturnValueOnce(undefined);
        let rejectFinish!: (err: Error) => void;
        const failingPromise = new Promise<void>((_, r) => {
          rejectFinish = r;
        });
        runner.timers.beginFinish("m-lost-err");
        runner.timers.registerFinishPromise("m-lost-err", failingPromise);
        runner.timers.beginRuntime("m-lost-err");

        const errTask = svc.forceFinishMatchForDisband("m-lost-err", "r-1");
        rejectFinish(new Error("lost finish failed"));
        await expect(errTask).rejects.toThrow("lost finish failed");
        expect(runner.timers.getRuntimeGeneration("m-lost-err")).toBe(0);
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect((svc as any).matchCommand.deregisterMatch).toHaveBeenCalledWith(
          "m-lost-err",
        );
        expect((svc as any).matchCommand.disposeStream).not.toHaveBeenCalled();
      });

      it("skips cleanup when ownership lease changed while awaiting finish (resolve & reject)", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        (svc as any).prisma.match.findUnique = vi
          .fn()
          .mockResolvedValue({ status: "FINISHED" });
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 1, leaseValue: "lease-old" })
          .mockReturnValueOnce({ fence: 2, leaseValue: "lease-new" });

        let resolveFinish!: () => void;
        const finishPromise = new Promise<void>((r) => {
          resolveFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-reacq-ok");
        runner.timers.registerFinishPromise("m-reacq-ok", finishPromise);

        const okTask = svc.forceFinishMatchForDisband("m-reacq-ok", "r-1");
        resolveFinish();
        expect(await okTask).toBeNull();
        expect(ownership.release).not.toHaveBeenCalled();
        expect(
          (svc as any).matchCommand.deregisterMatch,
        ).not.toHaveBeenCalled();
        expect((svc as any).matchCommand.disposeStream).not.toHaveBeenCalled();

        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 3, leaseValue: "lease-old-2" })
          .mockReturnValueOnce({ fence: 4, leaseValue: "lease-new-2" });
        let rejectFinish!: (err: Error) => void;
        const failingPromise = new Promise<void>((_, r) => {
          rejectFinish = r;
        });
        runner.timers.beginFinish("m-reacq-err");
        runner.timers.registerFinishPromise("m-reacq-err", failingPromise);
        runner.timers.beginRuntime("m-reacq-err");

        const errTask = svc.forceFinishMatchForDisband("m-reacq-err", "r-1");
        rejectFinish(new Error("old finish failed"));
        await expect(errTask).rejects.toThrow("old finish failed");
        expect(runner.timers.getRuntimeGeneration("m-reacq-err")).toBe(1);
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect(
          (svc as any).matchCommand.deregisterMatch,
        ).not.toHaveBeenCalled();
      });

      it("cancels runtime bookkeeping when awaitFinish resolves with the same lease still held", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const prisma = (svc as any).prisma;
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValue({ status: "FINISHED" });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 5,
          leaseValue: "lease-still-held",
        });
        let resolveFinish!: () => void;
        const finishPromise = new Promise<void>((r) => {
          resolveFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-still-held");
        runner.timers.registerFinishPromise("m-still-held", finishPromise);
        runner.timers.beginRuntime("m-still-held");

        const task = svc.forceFinishMatchForDisband("m-still-held", "r-1");
        resolveFinish();
        expect(await task).toBeNull();
        expect(runner.timers.getRuntimeGeneration("m-still-held")).toBe(0);
        expect(ownership.release).toHaveBeenCalledWith("m-still-held");
        expect((svc as any).matchCommand.deregisterMatch).toHaveBeenCalledWith(
          "m-still-held",
        );
        expect((svc as any).matchCommand.disposeStream).toHaveBeenCalledWith(
          "m-still-held",
        );
      });

      it("hands off for recovery and defers disband when awaitFinish resolves with same lease held but DB is still ROUND_ACTIVE", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const prisma = (svc as any).prisma;
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValue({ status: "ROUND_ACTIVE" });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 7,
          leaseValue: "lease-non-terminal",
        });
        const order: string[] = [];
        matchCommand.deregisterMatch.mockImplementation(() => {
          order.push("deregisterMatch");
        });
        ownership.handoffForRecovery.mockImplementation(async () => {
          order.push("handoffForRecovery");
        });

        let resolveFinish!: () => void;
        const finishPromise = new Promise<void>((r) => {
          resolveFinish = r;
        });
        const runner = (svc as any).roundRunner;
        runner.timers.beginFinish("m-not-finished");
        runner.timers.registerFinishPromise("m-not-finished", finishPromise);
        runner.timers.beginRuntime("m-not-finished");

        const task = svc.forceFinishMatchForDisband("m-not-finished", "r-1");
        resolveFinish();
        await expect(task).rejects.toThrow(MatchDisbandDeferredError);

        expect(prisma.match.findUnique).toHaveBeenCalledWith({
          where: { id: "m-not-finished" },
          select: { status: true },
        });
        expect(runner.timers.getRuntimeGeneration("m-not-finished")).toBe(0);
        expect(order).toEqual(["deregisterMatch", "handoffForRecovery"]);
        expect(ownership.release).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
      });

      it("defers disband and cancels local loop when awaitFinish resolves with DEREGISTER_ONLY or NONE and DB is still ROUND_ACTIVE", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const prisma = (svc as any).prisma;
        const runner = (svc as any).roundRunner;

        // Case 1: DEREGISTER_ONLY (lease gone) while DB is still ROUND_ACTIVE
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" });
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 1, leaseValue: "lease-gone" })
          .mockReturnValueOnce(undefined);
        let resolveLost!: () => void;
        runner.timers.beginFinish("m-lost-active");
        runner.timers.registerFinishPromise(
          "m-lost-active",
          new Promise<void>((r) => {
            resolveLost = r;
          }),
        );
        runner.timers.beginRuntime("m-lost-active");
        const lostTask = svc.forceFinishMatchForDisband("m-lost-active", "r-1");
        resolveLost();
        await expect(lostTask).rejects.toThrow(MatchDisbandDeferredError);
        expect(runner.timers.getRuntimeGeneration("m-lost-active")).toBe(0);
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith(
          "m-lost-active",
        );
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();

        // Case 2: NONE (new lease held by another runtime) while DB is still ROUND_ACTIVE
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" });
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 2, leaseValue: "lease-old" })
          .mockReturnValueOnce({ fence: 3, leaseValue: "lease-new" });
        let resolveReacq!: () => void;
        runner.timers.beginFinish("m-reacq-active");
        runner.timers.registerFinishPromise(
          "m-reacq-active",
          new Promise<void>((r) => {
            resolveReacq = r;
          }),
        );
        const reacqGen = runner.timers.beginRuntime("m-reacq-active");
        const reacqTask = svc.forceFinishMatchForDisband(
          "m-reacq-active",
          "r-1",
        );
        resolveReacq();
        await expect(reacqTask).rejects.toThrow(MatchDisbandDeferredError);
        expect(runner.timers.getRuntimeGeneration("m-reacq-active")).toBe(
          reacqGen,
        );
        expect(matchCommand.deregisterMatch).not.toHaveBeenCalledWith(
          "m-reacq-active",
        );
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();

        // Case 3: DB check error after awaitFinish defers disband instead of throwing raw error
        prisma.match.findUnique = vi
          .fn()
          .mockRejectedValueOnce(new Error("db hiccup"));
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 4, leaseValue: "lease-4" })
          .mockReturnValueOnce(undefined);
        let resolveDbErr!: () => void;
        runner.timers.beginFinish("m-db-err-active");
        runner.timers.registerFinishPromise(
          "m-db-err-active",
          new Promise<void>((r) => {
            resolveDbErr = r;
          }),
        );
        const dbErrTask = svc.forceFinishMatchForDisband(
          "m-db-err-active",
          "r-1",
        );
        resolveDbErr();
        await expect(dbErrTask).rejects.toThrow(MatchDisbandDeferredError);
      });

      it("skips canTransition + transition when state machine is already FINISHED", async () => {
        // The SM reached FINISHED before this method ran (e.g. rapid
        // double-disband). We must not call transition() again (it would
        // throw), but we still read totalRounds and call finishMatch.
        const { svc } = buildService();
        const transition = vi.fn();
        const canTransition = vi.fn().mockReturnValue(true);
        const finishMatchSm = vi.fn();
        const getState = vi
          .fn()
          .mockReturnValue({ status: "FINISHED", currentRoundNo: 3 });
        const persistStateMachine = vi.fn().mockResolvedValue(undefined);
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition,
          transition,
          finishMatch: finishMatchSm,
          getState,
        });
        matchService.persistStateMachine = persistStateMachine;
        matchService.finishMatch = vi
          .fn()
          .mockResolvedValue({ winnerId: null, endedAt: new Date() });

        const result = await svc.forceFinishMatchForDisband(
          "m-already-done",
          "r-already-done",
        );

        // State machine is already FINISHED — transition must NOT be called
        expect(transition).not.toHaveBeenCalled();
        expect(finishMatchSm).not.toHaveBeenCalled();
        expect(persistStateMachine).not.toHaveBeenCalled();
        // finishMatch IS called (ensures DB row is marked finished)
        expect(matchService.finishMatch).toHaveBeenCalledWith(
          "m-already-done",
          null,
          "r-already-done",
          true,
          true,
        );
        // totalRounds comes from state machine
        expect(result?.totalRounds).toBe(3);
      });

      it("preserves NATURAL finish mode and winnerId when SM is already FINISHED with terminationReason NATURAL", async () => {
        const { svc } = buildService();
        const transition = vi.fn();
        const finishMatchSm = vi.fn();
        const persistStateMachine = vi.fn();
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          getState: vi.fn().mockReturnValue({
            status: "FINISHED",
            terminationReason: "NATURAL",
            winnerId: "p-natural-win",
            currentRoundNo: 5,
          }),
          canTransition: vi.fn().mockReturnValue(false),
          transition,
          finishMatch: finishMatchSm,
        });
        matchService.persistStateMachine = persistStateMachine;
        matchService.finishMatch = vi.fn().mockResolvedValue({
          winnerId: "p-natural-win",
          endedAt: new Date(),
        });

        const result = await svc.forceFinishMatchForDisband(
          "m-nat-done",
          "r-nat-done",
        );

        expect(transition).not.toHaveBeenCalled();
        expect(finishMatchSm).not.toHaveBeenCalled();
        expect(persistStateMachine).not.toHaveBeenCalled();
        expect(matchService.finishMatch).toHaveBeenCalledWith(
          "m-nat-done",
          "p-natural-win",
          "r-nat-done",
          false,
          true,
        );
        expect(result?.winnerId).toBe("p-natural-win");
        expect(result?.totalRounds).toBe(5);
      });

      it("preserves legacy FINISHED blob with non-null winnerId and undefined terminationReason as natural", async () => {
        const { svc } = buildService();
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          getState: vi.fn().mockReturnValue({
            status: "FINISHED",
            winnerId: "p-legacy-win",
            currentRoundNo: 4,
          }),
          canTransition: vi.fn().mockReturnValue(false),
          transition: vi.fn(),
          finishMatch: vi.fn(),
        });
        matchService.finishMatch = vi.fn().mockResolvedValue({
          winnerId: "p-legacy-win",
          endedAt: new Date(),
        });

        const result = await svc.forceFinishMatchForDisband(
          "m-legacy-nat",
          "r-legacy-nat",
        );

        expect(matchService.finishMatch).toHaveBeenCalledWith(
          "m-legacy-nat",
          "p-legacy-win",
          "r-legacy-nat",
          false,
          true,
        );
        expect(result?.winnerId).toBe("p-legacy-win");
      });

      it("returns null and logs when finishMatch is an idempotent no-op (returns null/undefined)", async () => {
        // finishMatch returns null when another caller already finished
        // the match (update count: 0 path). We must return null so the
        // caller knows NOT to re-emit MATCH_FINISHED.
        const { svc } = buildService();
        const finishMatchSm = vi.fn();
        const getState = vi
          .fn()
          .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 1 });
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: finishMatchSm,
          getState,
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("APPLIED");
        // Simulate the idempotent no-op: finishMatch returns null
        matchService.finishMatch = vi.fn().mockResolvedValue(null);
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        const result = await svc.forceFinishMatchForDisband(
          "m-idempotent",
          "r-idempotent",
        );

        expect(result).toBeNull();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "forceFinishMatchForDisband: match m-idempotent finishMatch returned null",
          ),
        );
      });

      it("logs a warn and re-throws when persistStateMachine throws inside the SM try block", async () => {
        // Regression: a transient Redis failure in persistStateMachine
        // must log at warn level and re-throw so the caller knows the
        // match was NOT cleanly persisted. The state machine itself is
        // not corrupted — only the Redis snapshot write failed.
        const { svc } = buildService();
        const persistError = new Error("Redis unavailable");
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 1 }),
        });
        matchService.persistStateMachine = vi
          .fn()
          .mockRejectedValueOnce(persistError);
        matchService.finishMatch = vi.fn();
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        await expect(
          svc.forceFinishMatchForDisband("m-persist-fail", "r-persist-fail"),
        ).rejects.toThrow("Redis unavailable");

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "forceFinishMatchForDisband: state-machine terminalization failed for match m-persist-fail",
          ),
        );
        // finishMatch must NOT be called after the SM try-block throws
        expect(matchService.finishMatch).not.toHaveBeenCalled();
      });

      it("hands off for recovery, evicts T0 SM, and throws MatchDisbandDeferredError when persistStateMachine returns RETRY", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("RETRY");
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-retry", "r-retry"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith("m-retry");
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m-retry");
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).toHaveBeenCalledWith("m-retry");
        expect(ownership.release).not.toHaveBeenCalled();
      });

      it("still throws MatchDisbandDeferredError when deregisterMatch or handoffForRecovery fails on RETRY", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        matchCommand.deregisterMatch.mockImplementationOnce(() => {
          throw new Error("deregister boom");
        });
        ownership.handoffForRecovery.mockRejectedValueOnce(
          new Error("redis handoff boom"),
        );
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("RETRY");
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-retry-err", "r-retry-err"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith(
          "m-retry-err",
        );
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(ownership.release).not.toHaveBeenCalled();
      });

      it("hands off for recovery and preserves match:active when persistStateMachine returns BLIND", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("BLIND");
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-blind", "r-blind"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith("m-blind");
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).toHaveBeenCalledWith("m-blind");
        expect(ownership.release).not.toHaveBeenCalled();
      });

      it("logs a warn, hands off for recovery without releasing match:active, and re-throws when finishMatch itself throws", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const dbError = new Error("DB write failed");
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("APPLIED");
        matchService.finishMatch = vi.fn().mockRejectedValueOnce(dbError);
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        await expect(
          svc.forceFinishMatchForDisband("m-db-fail", "r-db-fail"),
        ).rejects.toThrow("DB write failed");

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "forceFinishMatchForDisband: finishMatch failed for match m-db-fail",
          ),
        );
        expect(ownership.handoffForRecovery).toHaveBeenCalledWith("m-db-fail");
        expect(ownership.release).not.toHaveBeenCalled();
      });

      it("skips evict/deregister/handoff when ownership moved to a new lease during persistStateMachine RETRY", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 5, leaseValue: "node-a:5" })
          .mockReturnValue({ fence: 6, leaseValue: "node-b:6" });
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("RETRY");
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-retry-reacq", "r-1"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.evictStateMachine).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect(matchService.finishMatch).not.toHaveBeenCalled();
      });

      it("evicts T0 SM and deregisters without handoff when lease is gone during persistStateMachine RETRY", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 5, leaseValue: "node-a:5" })
          .mockReturnValue(undefined);
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("RETRY");
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-retry-lost", "r-1"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.evictStateMachine).toHaveBeenCalledWith(
          "m-retry-lost",
        );
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith(
          "m-retry-lost",
        );
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
      });

      it("skips evict/deregister/handoff when ownership moved to a new lease during failing finishMatch", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        let currentOwner = { fence: 5, leaseValue: "node-a:5" };
        ownership.getOwnershipSnapshot.mockImplementation(() => currentOwner);
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
          getState: vi
            .fn()
            .mockReturnValue({ status: "ROUND_ACTIVE", currentRoundNo: 2 }),
        });
        matchService.persistStateMachine = vi.fn().mockResolvedValue("APPLIED");
        matchService.finishMatch = vi.fn().mockImplementationOnce(async () => {
          currentOwner = { fence: 6, leaseValue: "node-b:6" };
          throw new Error("DB write failed");
        });

        await expect(
          svc.forceFinishMatchForDisband("m-db-fail-reacq", "r-1"),
        ).rejects.toThrow("DB write failed");

        expect(matchService.evictStateMachine).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect(ownership.release).not.toHaveBeenCalled();
      });

      it("non-owner forwards force_finish_match via MatchCommandService, waits for DB FINISHED, and returns null without local mutation", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const prisma = (svc as any).prisma;
        ownership.isOwner.mockReturnValue(false);
        ownership.getOwnershipSnapshot.mockReturnValue(undefined);
        matchCommand.getNodeId.mockReturnValue("node-leader");
        const findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" })
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" })
          .mockResolvedValueOnce({ status: "FINISHED" });
        prisma.match.findUnique = findUnique;
        matchService.getStateMachine = vi.fn();
        matchService.persistStateMachine = vi.fn();
        matchService.finishMatch = vi.fn();

        const result = await svc.forceFinishMatchForDisband(
          "m-remote",
          "r-remote",
          "host-remote",
        );

        expect(result).toBeNull();
        expect(matchCommand.forward).toHaveBeenCalledTimes(1);
        expect(matchCommand.forward).toHaveBeenCalledWith(
          expect.objectContaining({
            schemaVersion: 1,
            matchId: "m-remote",
            emittedByNodeId: "node-leader",
            body: expect.objectContaining({
              type: "force_finish_match",
              expectedHostId: "host-remote",
              expiresAt: expect.any(Number),
            }),
          }),
        );
        expect(findUnique).toHaveBeenCalledTimes(3);
        expect(matchService.getStateMachine).not.toHaveBeenCalled();
        expect(matchService.persistStateMachine).not.toHaveBeenCalled();
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        expect(ownership.release).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
      });

      it("non-owner skips forwarding and returns null when DB match is already FINISHED or missing", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const prisma = (svc as any).prisma;
        ownership.isOwner.mockReturnValue(false);
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "FINISHED" })
          .mockResolvedValueOnce(null);
        matchService.getStateMachine = vi.fn();
        matchService.persistStateMachine = vi.fn();
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-done-db", "r-1"),
        ).resolves.toBeNull();
        await expect(
          svc.forceFinishMatchForDisband("m-missing-db", "r-1"),
        ).resolves.toBeNull();

        expect(matchCommand.forward).not.toHaveBeenCalled();
        expect(matchService.getStateMachine).not.toHaveBeenCalled();
        expect(matchService.persistStateMachine).not.toHaveBeenCalled();
        expect(matchService.finishMatch).not.toHaveBeenCalled();
      });

      it("non-owner throws MatchDisbandDeferredError when owner does not persist FINISHED before timeout", async () => {
        vi.useFakeTimers();
        try {
          const { svc } = buildService();
          const ownership = (svc as any).matchOwnership;
          const matchCommand = (svc as any).matchCommand;
          const prisma = (svc as any).prisma;
          ownership.isOwner.mockReturnValue(false);
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });

          const task = svc.forceFinishMatchForDisband(
            "m-timeout",
            "r-timeout",
            "host-timeout",
          );
          const assertion = expect(task).rejects.toThrow(
            MatchDisbandDeferredError,
          );
          await vi.advanceTimersByTimeAsync(2_100);
          await assertion;

          expect(matchCommand.forward).toHaveBeenCalledTimes(1);
          expect(ownership.acquireForOrphanDisband).toHaveBeenCalledWith(
            "m-timeout",
            "r-timeout",
          );
          expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it("defers disband without cancelling loop or mutating DB when ownership snapshot is already missing on entry", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const runner = (svc as any).roundRunner;
        const cancelSpy = vi.spyOn(runner, "cancelMatchLoop");
        ownership.isOwner.mockReturnValue(true);
        ownership.getOwnershipSnapshot.mockReturnValue(undefined);
        matchService.getStateMachine = vi.fn();
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-no-snap", "r-no-snap"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(cancelSpy).not.toHaveBeenCalled();
        expect(matchService.getStateMachine).not.toHaveBeenCalled();
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
      });

      it("non-owner logs alert and defers disband when orphaned match is tombstoned (abort)", async () => {
        vi.useFakeTimers();
        try {
          const { svc } = buildService();
          const ownership = (svc as any).matchOwnership;
          const prisma = (svc as any).prisma;
          const errorSpy = vi
            .spyOn((svc as any).logger, "error")
            .mockImplementation(() => undefined);
          ownership.isOwner.mockReturnValue(false);
          ownership.acquireForOrphanDisband.mockResolvedValueOnce("abort");
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });

          const task = svc.forceFinishMatchForDisband(
            "m-tombstoned",
            "r-tombstoned",
          );
          const assertion = expect(task).rejects.toThrow(
            MatchDisbandDeferredError,
          );
          await vi.advanceTimersByTimeAsync(2_100);
          await assertion;

          expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining("[ALERT][DISBAND_TOMBSTONED]"),
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it("non-owner acquires fenced lease and force-finishes orphaned match when canonical state and lease are absent", async () => {
        vi.useFakeTimers();
        try {
          const { svc, redis } = buildService();
          const ownership = (svc as any).matchOwnership;
          const matchCommand = (svc as any).matchCommand;
          const prisma = (svc as any).prisma;
          const endedAt = new Date(1700000000000);
          ownership.isOwner.mockReturnValue(false);
          ownership.acquireForOrphanDisband.mockResolvedValueOnce("acquired");
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });
          vi.spyOn(redis, "get").mockResolvedValueOnce(null);
          matchService.getStateMachine = vi.fn().mockResolvedValue(undefined);
          matchService.finishMatch = vi.fn().mockResolvedValue({
            id: "m-orphan",
            winnerId: null,
            endedAt,
          });

          const task = svc.forceFinishMatchForDisband("m-orphan", "r-orphan");
          await vi.advanceTimersByTimeAsync(2_100);
          const result = await task;

          expect(matchCommand.forward).toHaveBeenCalledTimes(1);
          expect(redis.get).toHaveBeenCalledWith("match:state:m-orphan");
          expect(ownership.acquireForOrphanDisband).toHaveBeenCalledWith(
            "m-orphan",
            "r-orphan",
          );
          expect(matchService.evictStateMachine).toHaveBeenCalledWith(
            "m-orphan",
          );
          expect(
            vi.mocked(matchService.evictStateMachine).mock
              .invocationCallOrder[0],
          ).toBeLessThan(
            vi.mocked(matchService.getStateMachine).mock.invocationCallOrder[0],
          );
          expect(ownership.assertOwnership).toHaveBeenCalledWith("m-orphan");
          expect(matchService.finishMatch).toHaveBeenCalledWith(
            "m-orphan",
            null,
            "r-orphan",
            true,
            true,
          );
          expect(ownership.release).toHaveBeenCalledWith("m-orphan");
          expect(result).toEqual({
            matchId: "m-orphan",
            winnerId: null,
            totalRounds: 0,
            finishedAt: endedAt,
          });
        } finally {
          vi.useRealTimers();
        }
      });

      it("non-owner wraps transient orphan force-finish errors as MatchDisbandDeferredError", async () => {
        vi.useFakeTimers();
        try {
          const { svc, redis } = buildService();
          const ownership = (svc as any).matchOwnership;
          const prisma = (svc as any).prisma;
          ownership.isOwner.mockReturnValue(false);
          ownership.acquireForOrphanDisband.mockResolvedValueOnce("acquired");
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });
          vi.spyOn(redis, "get").mockResolvedValueOnce(null);
          matchService.getStateMachine = vi
            .fn()
            .mockRejectedValueOnce(new Error("redis hydrate timeout"));
          matchService.finishMatch = vi.fn();

          const task = svc.forceFinishMatchForDisband(
            "m-orphan-err",
            "r-orphan-err",
          );
          const assertion = expect(task).rejects.toThrow(
            MatchDisbandDeferredError,
          );
          await vi.advanceTimersByTimeAsync(2_100);
          await assertion;

          expect(matchService.finishMatch).not.toHaveBeenCalled();
          expect(ownership.release).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it("aborts finishMatch and stream disposal when lease is lost while awaiting getStateMachine() returning undefined", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        ownership.isOwner.mockReturnValue(true);
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 5, leaseValue: "node-a:5" })
          .mockReturnValueOnce({ fence: 5, leaseValue: "node-a:5" })
          .mockReturnValue(undefined);
        ownership.assertOwnership.mockResolvedValueOnce(false);
        matchService.getStateMachine = vi.fn().mockResolvedValue(undefined);
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-lost-sm", "r-lost-sm"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(ownership.assertOwnership).toHaveBeenCalledWith("m-lost-sm");
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m-lost-sm");
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
      });

      it("aborts finishMatch and stream disposal when ownership snapshot changes while awaiting getStateMachine() returning undefined", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        ownership.isOwner.mockReturnValue(true);
        ownership.getOwnershipSnapshot
          .mockReturnValueOnce({ fence: 5, leaseValue: "node-a:5" })
          .mockReturnValue({ fence: 6, leaseValue: "node-b:6" });
        matchService.getStateMachine = vi.fn().mockResolvedValue(undefined);
        matchService.finishMatch = vi.fn();

        await expect(
          svc.forceFinishMatchForDisband("m-fence-sm", "r-fence-sm"),
        ).rejects.toThrow(MatchDisbandDeferredError);

        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(matchCommand.deregisterMatch).not.toHaveBeenCalled();
        expect(ownership.release).not.toHaveBeenCalled();
        expect(ownership.handoffForRecovery).not.toHaveBeenCalled();
      });

      it("non-owner does not acquire orphan lease when canonical state still exists after timeout", async () => {
        vi.useFakeTimers();
        try {
          const { svc, redis } = buildService();
          const ownership = (svc as any).matchOwnership;
          const prisma = (svc as any).prisma;
          ownership.isOwner.mockReturnValue(false);
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });
          vi.spyOn(redis, "get").mockResolvedValueOnce(
            '{"status":"ROUND_ACTIVE"}',
          );
          matchService.finishMatch = vi.fn();

          const task = svc.forceFinishMatchForDisband("m-live-orphan", "r-1");
          const assertion = expect(task).rejects.toThrow(
            MatchDisbandDeferredError,
          );
          await vi.advanceTimersByTimeAsync(2_100);
          await assertion;

          expect(ownership.acquireForOrphanDisband).not.toHaveBeenCalled();
          expect(matchService.finishMatch).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });

      it("non-owner throws MatchDisbandDeferredError when forward or DB status check fails", async () => {
        const { svc } = buildService();
        const ownership = (svc as any).matchOwnership;
        const matchCommand = (svc as any).matchCommand;
        const prisma = (svc as any).prisma;
        ownership.isOwner.mockReturnValue(false);

        prisma.match.findUnique = vi
          .fn()
          .mockRejectedValueOnce(new Error("db down"));
        await expect(
          svc.forceFinishMatchForDisband("m-db-err", "r-1"),
        ).rejects.toThrow(MatchDisbandDeferredError);
        expect(matchCommand.forward).not.toHaveBeenCalled();

        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" });
        matchCommand.forward.mockRejectedValueOnce(new Error("redis down"));
        await expect(
          svc.forceFinishMatchForDisband("m-fwd-err", "r-1"),
        ).rejects.toThrow(MatchDisbandDeferredError);
      });

      it("handleForceFinishMatch side effect resolves roomId, finishes match, emits MATCH_FINISHED once, and returns APPLIED", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        const sideEffects = matchCommand.setSideEffects.mock.calls[0][0];
        ownership.currentFence.mockReturnValue({
          fence: 7,
          leaseValue: "node-a:7",
        });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 7,
          leaseValue: "node-a:7",
        });
        const endedAt = new Date(1700000000000);
        roomService.getRoom = vi.fn().mockResolvedValue({
          id: "r-owner",
          hostId: "host-1",
        });
        roomService.checkPresenceBatch = vi
          .fn()
          .mockResolvedValue(new Map([["host-1", false]]));
        matchService.getRoomIdByMatchId = vi.fn().mockResolvedValue("r-owner");
        matchService.getStateMachine = vi.fn().mockResolvedValue({
          getState: vi.fn().mockReturnValue({
            status: "FINISHED",
            terminationReason: "NATURAL",
            winnerId: "p-win",
            currentRoundNo: 4,
          }),
          canTransition: vi.fn().mockReturnValue(false),
          transition: vi.fn(),
          finishMatch: vi.fn(),
        });
        matchService.finishMatch = vi
          .fn()
          .mockImplementation(
            async (
              id: string,
              _winnerId: string | null,
              _roomId: string,
              _isAdmin?: boolean,
              _returnNull?: boolean,
              onClaimCommitted?: (m: {
                id: string;
                winnerId: string | null;
                endedAt: Date | null;
              }) => void,
            ) => {
              const row = { id, winnerId: "p-win", endedAt };
              onClaimCommitted?.(row);
              return row;
            },
          );
        const emit = vi.fn();
        const server = {
          to: vi.fn().mockReturnValue({ emit }),
        } as unknown as Server;

        const outcome = await sideEffects.handleForceFinishMatch(
          {
            eventId: "evt-ff-1",
            schemaVersion: 1,
            matchId: "m-owner-ff",
            emittedByNodeId: "node-b",
            emittedAt: Date.now(),
            body: {
              type: "force_finish_match",
              expectedHostId: "host-1",
              expiresAt: Date.now() + 2_000,
            },
          },
          { fence: 7, leaseValue: "node-a:7" },
          server,
        );

        expect(outcome).toBe("APPLIED");
        expect(matchService.finishMatch).toHaveBeenCalledWith(
          "m-owner-ff",
          "p-win",
          "r-owner",
          false,
          true,
          expect.any(Function),
        );
        expect(server.to).toHaveBeenCalledWith("room:r-owner");
        expect(emit).toHaveBeenCalledWith(ServerEvent.MATCH_FINISHED, {
          matchId: "m-owner-ff",
          winnerId: "p-win",
          totalRounds: 4,
          finishedAt: endedAt.getTime(),
        });
        expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m-owner-ff");
        expect(matchCommand.disposeStream).toHaveBeenCalledWith("m-owner-ff");
        expect(ownership.release).toHaveBeenCalledWith("m-owner-ff");
        // Emit MUST happen before disposeStream and release so non-owner DB
        // polling does not race ahead of MATCH_FINISHED.
        expect(emit.mock.invocationCallOrder[0]).toBeLessThan(
          matchCommand.disposeStream.mock.invocationCallOrder[0],
        );
        expect(emit.mock.invocationCallOrder[0]).toBeLessThan(
          ownership.release.mock.invocationCallOrder[0],
        );
      });

      it("handleForceFinishMatch returns RETRY when in-flight natural finish resolves without committing DB FINISHED, and APPLIED when DB is FINISHED", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const runner = (svc as any).roundRunner;
        const prisma = (svc as any).prisma;
        const sideEffects = matchCommand.setSideEffects.mock.calls[0][0];
        const server = {
          to: vi.fn().mockReturnValue({ emit: vi.fn() }),
        } as unknown as Server;
        const env = {
          eventId: "evt-ff-nat",
          schemaVersion: 1 as const,
          matchId: "m-owner-nat",
          emittedByNodeId: "node-b",
          emittedAt: Date.now(),
          body: {
            type: "force_finish_match" as const,
            expectedHostId: "host-1",
            expiresAt: Date.now() + 2_000,
          },
        };

        roomService.getRoom = vi.fn().mockResolvedValue({
          id: "r-nat",
          hostId: "host-1",
        });
        roomService.checkPresenceBatch = vi
          .fn()
          .mockResolvedValue(new Map([["host-1", false]]));
        matchService.getRoomIdByMatchId = vi.fn().mockResolvedValue("r-nat");
        vi.spyOn(runner, "isMatchFinishing").mockReturnValue(true);
        vi.spyOn(runner, "awaitFinish").mockResolvedValue(undefined);

        // Natural finish aborted (e.g. lost lease on RETRY) -> DB still ROUND_ACTIVE
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "ROUND_ACTIVE" });
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 4, leaseValue: "node-a:4" },
            server,
          ),
        ).resolves.toBe("RETRY");

        // Natural finish committed -> DB is FINISHED
        prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "FINISHED" });
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 4, leaseValue: "node-a:4" },
            server,
          ),
        ).resolves.toBe("APPLIED");
      });

      it("handleForceFinishMatch skips MATCH_FINISHED on claim miss, returns RETRY on non-APPLIED persist or lost lease, and returns DUPLICATE_SUBMISSION when roomId missing", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        const sideEffects = matchCommand.setSideEffects.mock.calls[0][0];
        const emit = vi.fn();
        const server = {
          to: vi.fn().mockReturnValue({ emit }),
        } as unknown as Server;
        const env = {
          eventId: "evt-ff-2",
          schemaVersion: 1 as const,
          matchId: "m-owner-ff-2",
          emittedByNodeId: "node-b",
          emittedAt: Date.now(),
          body: {
            type: "force_finish_match" as const,
            expectedHostId: "host-1",
            expiresAt: Date.now() + 2_000,
          },
        };
        roomService.getRoom = vi.fn().mockResolvedValue({
          id: "r-2",
          hostId: "host-1",
        });
        roomService.checkPresenceBatch = vi
          .fn()
          .mockResolvedValue(new Map([["host-1", false]]));

        // Missing roomId -> terminal no-op (acked)
        matchService.getRoomIdByMatchId = vi
          .fn()
          .mockResolvedValueOnce(undefined);
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 1, leaseValue: "node-a:1" },
            server,
          ),
        ).resolves.toBe("DUPLICATE_SUBMISSION");

        // Lost ownership while resolving roomId -> RETRY
        matchService.getRoomIdByMatchId = vi.fn().mockResolvedValueOnce("r-2");
        ownership.currentFence.mockReturnValueOnce(null);
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 1, leaseValue: "node-a:1" },
            server,
          ),
        ).resolves.toBe("RETRY");

        // persistStateMachine returns RETRY -> RETRY (no DB finish, no emit, no dispose)
        matchService.getRoomIdByMatchId = vi.fn().mockResolvedValueOnce("r-2");
        ownership.currentFence.mockReturnValueOnce({
          fence: 2,
          leaseValue: "node-a:2",
        });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 2,
          leaseValue: "node-a:2",
        });
        matchService.getStateMachine = vi.fn().mockResolvedValueOnce({
          getState: vi.fn().mockReturnValue({ status: "ROUND_ACTIVE" }),
          canTransition: vi.fn().mockReturnValue(true),
          transition: vi.fn(),
          finishMatch: vi.fn(),
        });
        matchService.persistStateMachine = vi
          .fn()
          .mockResolvedValueOnce("RETRY");
        matchService.finishMatch = vi.fn();
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 2, leaseValue: "node-a:2" },
            server,
          ),
        ).resolves.toBe("RETRY");
        expect(matchService.finishMatch).not.toHaveBeenCalled();
        expect(matchCommand.disposeStream).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();

        // DB finishMatch returns null (claim miss) -> APPLIED without emit (DB confirms FINISHED)
        matchService.getRoomIdByMatchId = vi.fn().mockResolvedValueOnce("r-2");
        ownership.currentFence.mockReturnValueOnce({
          fence: 2,
          leaseValue: "node-a:2",
        });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 2,
          leaseValue: "node-a:2",
        });
        matchService.getStateMachine = vi.fn().mockResolvedValueOnce(null);
        matchService.finishMatch = vi.fn().mockResolvedValueOnce(null);
        (svc as any).prisma.match.findUnique = vi
          .fn()
          .mockResolvedValueOnce({ status: "FINISHED" });
        await expect(
          sideEffects.handleForceFinishMatch(
            env,
            { fence: 2, leaseValue: "node-a:2" },
            server,
          ),
        ).resolves.toBe("APPLIED");
        expect(emit).not.toHaveBeenCalled();
      });

      it("handleForceFinishMatch still returns APPLIED if MATCH_FINISHED emit throws after DB commit", async () => {
        const { svc } = buildService();
        const matchCommand = (svc as any).matchCommand;
        const ownership = (svc as any).matchOwnership;
        const sideEffects = matchCommand.setSideEffects.mock.calls[0][0];
        ownership.currentFence.mockReturnValue({
          fence: 3,
          leaseValue: "node-a:3",
        });
        ownership.getOwnershipSnapshot.mockReturnValue({
          fence: 3,
          leaseValue: "node-a:3",
        });
        roomService.getRoom = vi.fn().mockResolvedValue({
          id: "r-emit-err",
          hostId: "host-1",
        });
        roomService.checkPresenceBatch = vi
          .fn()
          .mockResolvedValue(new Map([["host-1", false]]));
        matchService.getRoomIdByMatchId = vi
          .fn()
          .mockResolvedValue("r-emit-err");
        matchService.getStateMachine = vi.fn().mockResolvedValue(null);
        matchService.finishMatch = vi
          .fn()
          .mockImplementation(
            async (
              id: string,
              _winnerId: string | null,
              _roomId: string,
              _isAdmin?: boolean,
              _returnNull?: boolean,
              onClaimCommitted?: (m: {
                id: string;
                winnerId: string | null;
                endedAt: Date | null;
              }) => void,
            ) => {
              const row = {
                id,
                winnerId: null,
                endedAt: new Date(1700000000000),
              };
              onClaimCommitted?.(row);
              return row;
            },
          );
        const server = {
          to: vi.fn().mockReturnValue({
            emit: vi.fn(() => {
              throw new Error("socket emit boom");
            }),
          }),
        } as unknown as Server;

        await expect(
          sideEffects.handleForceFinishMatch(
            {
              eventId: "evt-ff-emit-err",
              schemaVersion: 1,
              matchId: "m-emit-err",
              emittedByNodeId: "node-b",
              emittedAt: Date.now(),
              body: {
                type: "force_finish_match",
                expectedHostId: "host-1",
                expiresAt: Date.now() + 2_000,
              },
            },
            { fence: 3, leaseValue: "node-a:3" },
            server,
          ),
        ).resolves.toBe("APPLIED");
      });

      it("after forward timeout, owner acks stale/reconnected-host/host-changed force_finish_match as no-op and retries on presence read error without calling finishMatch", async () => {
        vi.useFakeTimers();
        try {
          const { svc } = buildService();
          const matchCommand = (svc as any).matchCommand;
          const ownership = (svc as any).matchOwnership;
          const prisma = (svc as any).prisma;
          const sideEffects = matchCommand.setSideEffects.mock.calls[0][0];
          const emit = vi.fn();
          const server = {
            to: vi.fn().mockReturnValue({ emit }),
          } as unknown as Server;

          // Step 1: non-owner forwards command and times out after 2s -> deferred.
          ownership.isOwner.mockReturnValue(false);
          prisma.match.findUnique = vi
            .fn()
            .mockResolvedValue({ status: "ROUND_ACTIVE" });
          (svc as any).redis.get = vi
            .fn()
            .mockResolvedValue('{"status":"ROUND_ACTIVE"}');
          const task = svc.forceFinishMatchForDisband(
            "m-deferred",
            "r-deferred",
            "host-1",
          );
          const assertion = expect(task).rejects.toThrow(
            MatchDisbandDeferredError,
          );
          await vi.advanceTimersByTimeAsync(2_100);
          await assertion;
          const forwardedEnv = matchCommand.forward.mock.calls[0][0];

          // Step 2: host reconnects and owner reads the expired command.
          ownership.isOwner.mockReturnValue(true);
          ownership.currentFence.mockReturnValue({
            fence: 9,
            leaseValue: "node-owner:9",
          });
          matchService.getRoomIdByMatchId = vi
            .fn()
            .mockResolvedValue("r-deferred");
          matchService.finishMatch = vi.fn();
          roomService.getRoom = vi.fn().mockResolvedValue({
            id: "r-deferred",
            hostId: "host-1",
          });
          roomService.checkPresenceBatch = vi
            .fn()
            .mockResolvedValue(new Map([["host-1", true]]));

          await expect(
            sideEffects.handleForceFinishMatch(
              forwardedEnv,
              { fence: 9, leaseValue: "node-owner:9" },
              server,
            ),
          ).resolves.toBe("DUPLICATE_SUBMISSION");
          expect(matchService.finishMatch).not.toHaveBeenCalled();
          expect(emit).not.toHaveBeenCalled();

          // Non-expired command with host online -> no-op ACK.
          const freshEnv = {
            ...forwardedEnv,
            body: {
              ...forwardedEnv.body,
              expiresAt: Date.now() + 2_000,
            },
          };
          await expect(
            sideEffects.handleForceFinishMatch(
              freshEnv,
              { fence: 9, leaseValue: "node-owner:9" },
              server,
            ),
          ).resolves.toBe("DUPLICATE_SUBMISSION");
          expect(matchService.finishMatch).not.toHaveBeenCalled();

          // Host transferred -> no-op ACK.
          roomService.getRoom = vi.fn().mockResolvedValue({
            id: "r-deferred",
            hostId: "host-2",
          });
          await expect(
            sideEffects.handleForceFinishMatch(
              freshEnv,
              { fence: 9, leaseValue: "node-owner:9" },
              server,
            ),
          ).resolves.toBe("DUPLICATE_SUBMISSION");
          expect(matchService.finishMatch).not.toHaveBeenCalled();

          // Presence read fails -> RETRY without finishing match.
          roomService.getRoom = vi.fn().mockResolvedValue({
            id: "r-deferred",
            hostId: "host-1",
          });
          roomService.checkPresenceBatch = vi
            .fn()
            .mockRejectedValue(new Error("redis timeout"));
          await expect(
            sideEffects.handleForceFinishMatch(
              freshEnv,
              { fence: 9, leaseValue: "node-owner:9" },
              server,
            ),
          ).resolves.toBe("RETRY");
          expect(matchService.finishMatch).not.toHaveBeenCalled();
          expect(emit).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe("setServer", () => {
      it("wires server to lobbyCountdown so boot recovery can drain buffered events", () => {
        const { svc } = buildService();
        const mockSrv = {
          to: vi.fn().mockReturnValue({ emit: vi.fn() }),
        } as unknown as Server;
        const setServerSpy = vi.spyOn((svc as any).lobbyCountdown, "setServer");

        (svc as any).setServer(mockSrv);

        expect((svc as any).server).toBe(mockSrv);
        expect(setServerSpy).toHaveBeenCalledWith(mockSrv);
      });
    });

    describe("stopRoomRuntime", () => {
      it("releases lease, deregisters consumer, evicts SM, and disposes stream even while clearCountdown hangs", async () => {
        const { svc } = buildService();
        let releaseHang!: () => void;
        (svc as any).lobbyCountdown.clearCountdown = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              releaseHang = resolve;
            }),
        );
        const releaseSpy = vi
          .spyOn((svc as any).matchOwnership, "release")
          .mockResolvedValue(undefined);
        const deregisterSpy = vi.spyOn(
          (svc as any).matchCommand,
          "deregisterMatch",
        );
        const evictSpy = vi.spyOn(matchService, "evictStateMachine");
        const disposeSpy = vi
          .spyOn((svc as any).matchCommand, "disposeStream")
          .mockResolvedValue(undefined);

        const stopPromise = svc.stopRoomRuntime("r-hang", "m-hang", {
          cancelMatchBeforeClear: true,
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(releaseSpy).toHaveBeenCalledWith("m-hang");
        expect(deregisterSpy).toHaveBeenCalledWith("m-hang");
        expect(evictSpy).toHaveBeenCalledWith("m-hang");
        expect(disposeSpy).toHaveBeenCalledWith("m-hang");

        releaseHang();
        await stopPromise;
      });

      it("clears the lobby countdown timer, removes the in-memory slot, and runs clearPersistedCountdown", async () => {
        const { svc, multiSpy } = buildService();
        // Seed an active lobby countdown
        (svc as any).lobbyCountdown.lobbyCountdowns.set("r1", {
          timer: setTimeout(() => undefined, 100),
          countdownEndsAt: Date.now() + 5000,
        });

        await svc.stopRoomRuntime("r1", null);

        // In-memory slot cleared
        expect((svc as any).lobbyCountdown.lobbyCountdowns.has("r1")).toBe(
          false,
        );
        // clearPersistedCountdown fires the multi() chain
        expect(multiSpy).toHaveBeenCalled();
      });

      it("calls cancelMatchLoop when a matchId is provided (no countdown active)", async () => {
        const { svc } = buildService();
        // Seed match-level state so we can assert cancellation
        (svc as any).roundRunner.timers.initUsedQuestions("m1");
        (svc as any).roundRunner.timers.markQuestionUsed("m1", "q1");
        (svc as any).roundRunner.timers.addTimer(
          "m1",
          setTimeout(() => undefined, 100),
        );

        await svc.stopRoomRuntime("r2", "m1");

        // match-level state was cleared and T0 cache evicted
        expect(
          (svc as any).roundRunner.timers.getUsedQuestions("m1"),
        ).toBeUndefined();
        expect((svc as any).roundRunner.timers.hasTimers("m1")).toBe(false);
        expect(matchService.evictStateMachine).toHaveBeenCalledWith("m1");
      });

      it("is a no-op for runtime state when neither countdown nor matchId are present", async () => {
        const { svc } = buildService();

        // Should not throw
        await expect(svc.stopRoomRuntime("r3", null)).resolves.toBeUndefined();
      });

      it("cancels match state when matchId is provided even with an active countdown", async () => {
        const { svc } = buildService();
        (svc as any).lobbyCountdown.lobbyCountdowns.set("r4", {
          timer: setTimeout(() => undefined, 100),
          countdownEndsAt: Date.now() + 5000,
        });
        (svc as any).roundRunner.timers.initUsedQuestions("m4");
        (svc as any).roundRunner.timers.markQuestionUsed("m4", "q1");

        await svc.stopRoomRuntime("r4", "m4");

        // Both layers cleaned
        expect((svc as any).lobbyCountdown.lobbyCountdowns.has("r4")).toBe(
          false,
        );
        expect(
          (svc as any).roundRunner.timers.getUsedQuestions("m4"),
        ).toBeUndefined();
      });

      it("cancels match loop synchronously before awaiting clearCountdown when cancelMatchBeforeClear is true", async () => {
        const { svc } = buildService();
        let resolveClear!: () => void;
        (svc as any).lobbyCountdown.clearCountdown = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveClear = resolve;
            }),
        );
        const cancelSpy = vi.spyOn((svc as any).roundRunner, "cancelMatchLoop");

        const stopPromise = svc.stopRoomRuntime("r-reset", "m-reset", {
          cancelMatchBeforeClear: true,
        });

        expect(cancelSpy).toHaveBeenCalledWith("m-reset");
        resolveClear();
        await stopPromise;
      });
    });

    // ---- emitRoomTerminated ----
    describe("emitRoomTerminated", () => {
      it("emits ROOM_TERMINATED to the room channel when server is wired up", () => {
        const { svc } = buildService();
        const emitSpy = vi.fn();
        const toSpy = vi.fn().mockReturnValue({ emit: emitSpy });
        (svc as any).setServer({ to: toSpy } as unknown as Server);

        svc.emitRoomTerminated("r1", {
          matchId: "m1",
          message: "Abandoned by host",
        });

        expect(toSpy).toHaveBeenCalledWith(expect.stringContaining("r1"));
        expect(emitSpy).toHaveBeenCalledWith(
          ServerEvent.ROOM_TERMINATED,
          expect.objectContaining({
            roomId: "r1",
            reason: "ADMIN_TERMINATED",
            matchId: "m1",
            message: "Abandoned by host",
          }),
        );
        // terminatedAt is a number
        const payload = emitSpy.mock.calls[0][1] as {
          terminatedAt: number;
        };
        expect(typeof payload.terminatedAt).toBe("number");
      });

      it("emits ROOM_TERMINATED with null matchId and undefined message when only the room is provided", () => {
        const { svc } = buildService();
        const emitSpy = vi.fn();
        const toSpy = vi.fn().mockReturnValue({ emit: emitSpy });
        (svc as any).setServer({ to: toSpy } as unknown as Server);

        svc.emitRoomTerminated("r2", { matchId: null });

        expect(emitSpy).toHaveBeenCalledWith(
          ServerEvent.ROOM_TERMINATED,
          expect.objectContaining({
            roomId: "r2",
            reason: "ADMIN_TERMINATED",
            matchId: null,
            message: undefined,
          }),
        );
      });

      it("logs a warning and does NOT emit when server has not been wired up", () => {
        // No setServer() call → server is undefined
        const { svc } = buildService();
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        // Should not throw
        expect(() =>
          svc.emitRoomTerminated("r3", { matchId: null }),
        ).not.toThrow();

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            "emitRoomTerminated: server not set, cannot emit for room r3",
          ),
        );
      });
    });
  });

  describe("launchRoomMatch outer-catch race-lost guard", () => {
    it("does NOT revert room status when the FOR UPDATE row reports ROOM_ALREADY_STARTED (B3 race-lost)", async () => {
      // New branch: the OUTER `catch (error) { if (isRaceLost) ... }`
      // arm at game-loop.service.ts:662-669. The INNER catch's
      // race-lost guard (around createMatch) is already covered
      // by the "B3 race-lost (createMatch)" test; the outer
      // catch's guard — reached when the transaction itself
      // throws ROOM_ALREADY_STARTED (e.g. another thread
      // committed STARTING between our outer read and our
      // FOR UPDATE) — was missing.
      const prisma = (service as any).prisma;
      vi.spyOn(prisma.__tx, "$queryRaw").mockResolvedValueOnce([
        {
          id: "r1",
          status: RoomStatus.STARTING,
          currentMatchId: null,
        },
      ]);
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.ROOM_ALREADY_STARTED });

      // CRITICAL: the outer catch's race-lost branch must NOT
      // call updateRoomStatus(WAITING) — the winning thread
      // owns the room and has already set it to STARTING.
      expect(updateRoomStatusSpy).not.toHaveBeenCalled();
      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollbackEmits).toHaveLength(0);
    });
  });

  describe("launchRoomMatch orphaned match cleanup", () => {
    it("deletes the created match, reverts room status, and re-throws if startMatchLoop throws", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });

      const loopError = new Error("loop initialization failed");
      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockRejectedValueOnce(loopError);

      const deleteSpy = vi
        .spyOn((service as any).prisma.match, "delete")
        .mockResolvedValueOnce({} as any);
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");
      const warnSpy = vi.spyOn((service as any).logger, "warn");

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("loop initialization failed");

      expect(deleteSpy).toHaveBeenCalledWith({
        where: { id: "m1" },
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "Deleting orphaned match m1 for room r1",
      );
      expect(updateRoomStatusSpy).toHaveBeenCalledWith(
        "r1",
        RoomStatus.WAITING,
        null,
      );

      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollbackEmits).toHaveLength(1);
    });

    it("logs at error level when deleting the orphaned match throws but still reverts room status and throws the original error", async () => {
      const emitSpy = vi.fn();
      (mockServer.to as any).mockReturnValue({ emit: emitSpy });

      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });

      const loopError = new Error("loop initialization failed");
      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockRejectedValueOnce(loopError);

      const deleteError = new Error("delete failed");
      const deleteSpy = vi
        .spyOn((service as any).prisma.match, "delete")
        .mockRejectedValueOnce(deleteError);
      const updateRoomStatusSpy = vi.spyOn(roomService, "updateRoomStatus");
      const errorSpy = vi.spyOn((service as any).logger, "error");

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("loop initialization failed");

      expect(deleteSpy).toHaveBeenCalledWith({
        where: { id: "m1" },
      });
      expect(errorSpy).toHaveBeenCalledWith(
        "Failed to delete orphaned match m1:",
        deleteError,
      );
      expect(updateRoomStatusSpy).toHaveBeenCalledWith(
        "r1",
        RoomStatus.WAITING,
        null,
      );

      const rollbackEmits = emitSpy.mock.calls.filter(
        (call) =>
          call[0] === ServerEvent.ROOM_STATUS_UPDATED &&
          (call[1] as { roomStatus: string }).roomStatus === RoomStatus.WAITING,
      );
      expect(rollbackEmits).toHaveLength(1);
    });

    it("logs at error level and rethrows when launchRoomMatch primary failure is a non-Error object (string)", async () => {
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);

      (matchService.createMatch as any) = vi
        .fn()
        .mockRejectedValueOnce("primary string failure");

      const errorSpy = vi.spyOn((service as any).logger, "error");

      let thrownErr: any;
      try {
        await (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        });
      } catch (err) {
        thrownErr = err;
      }

      expect(thrownErr).toBe("primary string failure");
      expect(errorSpy).toHaveBeenCalledWith(
        "Launch failed for room r1: primary string failure",
        undefined,
      );
    });
  });

  describe("B2b/B2c ownership acquire and release", () => {
    it("aborts launch when acquireOnLaunch returns false (no startMatchLoop)", async () => {
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });
      const ownership = (service as any).matchOwnership;
      ownership.acquireOnLaunch.mockResolvedValueOnce(false);
      const startLoopSpy = vi
        .spyOn((service as any).roundRunner, "startMatchLoop")
        .mockResolvedValue(undefined);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow(/could not acquire owner lease/);

      expect(startLoopSpy).not.toHaveBeenCalled();
      // Lease was never acquired → release is not part of this rollback path.
      expect(ownership.release).not.toHaveBeenCalled();
      // createMatch already wrote T0 + Redis bootstrap state → both must be cleaned up.
      expect(matchService.cleanupMatchRedisState).toHaveBeenCalledWith("m1", {
        preserveIfOwned: true,
      });
      expect(matchService.evictStateMachine).toHaveBeenCalledWith("m1");
    });

    it("releases ownership when startMatchLoop fails after a successful acquire", async () => {
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });
      const ownership = (service as any).matchOwnership;
      ownership.acquireOnLaunch.mockResolvedValueOnce(true);
      const cancelSpy = vi.spyOn(
        (service as any).roundRunner,
        "cancelMatchLoop",
      );
      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockRejectedValueOnce(new Error("loop-boom"));

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("loop-boom");

      expect(cancelSpy).toHaveBeenCalledWith("m1");
      expect(ownership.release).toHaveBeenCalledWith("m1");
    });

    it("stopRoomRuntime releases ownership when a matchId is provided", async () => {
      const ownership = createMockMatchOwnership();
      const redis = createMockRedisService() as any;
      vi.spyOn(redis.getClient(), "multi").mockImplementation(
        () =>
          ({
            set: () => ({ sadd: () => ({ exec: () => Promise.resolve([]) }) }),
            del: () => ({ srem: () => ({ exec: () => Promise.resolve([]) }) }),
            sadd: () => ({ exec: () => Promise.resolve([]) }),
            srem: () => ({ exec: () => Promise.resolve([]) }),
            exec: () => Promise.resolve([]),
          }) as any,
      );
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        createMockPrismaService() as any,
        new LobbyCountdownService(roomService, redis),
        ownership as any,
        createMockMatchCommand() as any,
        redis,
      );

      await svc.stopRoomRuntime("r1", "m1");
      expect(ownership.release).toHaveBeenCalledWith("m1");
    });

    it("forceFinishMatchForDisband releases ownership before finishing", async () => {
      const ownership = createMockMatchOwnership();
      const redis = createMockRedisService() as any;
      vi.spyOn(redis.getClient(), "multi").mockImplementation(
        () =>
          ({
            set: () => ({ sadd: () => ({ exec: () => Promise.resolve([]) }) }),
            del: () => ({ srem: () => ({ exec: () => Promise.resolve([]) }) }),
            sadd: () => ({ exec: () => Promise.resolve([]) }),
            srem: () => ({ exec: () => Promise.resolve([]) }),
            exec: () => Promise.resolve([]),
          }) as any,
      );
      (matchService.getStateMachine as any) = vi.fn().mockResolvedValue(null);
      (matchService.finishMatch as any) = vi.fn().mockResolvedValue(null);
      const matchCommand = createMockMatchCommand();
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        createMockPrismaService() as any,
        new LobbyCountdownService(roomService, redis),
        ownership as any,
        matchCommand as any,
        redis,
      );

      await svc.forceFinishMatchForDisband("m9", "r9");
      expect(ownership.release).toHaveBeenCalledWith("m9");
      // B4b: disband path must clean match:cmd + match:applied (no stopRoomRuntime).
      expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m9");
      expect(matchCommand.disposeStream).toHaveBeenCalledWith("m9");
    });

    it("logs and continues launch rollback when release throws after a successful acquire", async () => {
      vi.mocked(roomService.getRoom).mockResolvedValueOnce({
        id: "r1",
        status: RoomStatus.WAITING,
        currentMatchId: null,
        players: [{ userId: "p1" }, { userId: "p2" }],
      } as any);
      (matchService.createMatch as any) = vi
        .fn()
        .mockResolvedValue({ id: "m1" });
      const ownership = (service as any).matchOwnership;
      ownership.acquireOnLaunch.mockResolvedValueOnce(true);
      ownership.release.mockRejectedValueOnce(new Error("release-boom"));
      const cancelSpy = vi.spyOn(
        (service as any).roundRunner,
        "cancelMatchLoop",
      );
      vi.spyOn(
        (service as any).roundRunner,
        "startMatchLoop",
      ).mockRejectedValueOnce(new Error("loop-boom"));
      const errorSpy = vi
        .spyOn((service as any).logger, "error")
        .mockImplementation(() => undefined);

      await expect(
        (service as any).launchRoomMatch("r1", mockServer, {
          isAutoStart: false,
        }),
      ).rejects.toThrow("loop-boom");

      expect(cancelSpy).toHaveBeenCalledWith("m1");
      expect(ownership.release).toHaveBeenCalledWith("m1");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to release owner lease"),
        expect.anything(),
      );
    });
  });

  // ============================================================
  // Thin facades + B5 side-effect wiring in the constructor.
  // These exercise the `matchCommand.setSideEffects({...})` callback
  // and the `MatchRoundRunner` delegators so the uncovered lines get
  // hit without spinning up the full game loop.
  // ============================================================
  describe("constructor wiring: side effects + runner facades", () => {
    function captureSideEffects() {
      const setSideEffects = (
        (service as any).matchCommand.setSideEffects as ReturnType<typeof vi.fn>
      ).mock.calls[0][0] as {
        publishAnswerResult: (
          env: { body: { userId: string } },
          roomId: string,
          result: {
            submissionId: string;
            isCorrect: boolean;
            responseTimeMs: number;
          },
          roundNo: number,
          server: Server,
        ) => void;
        checkEarlyTermination: (
          matchId: string,
          roomId: string,
          server: Server,
        ) => Promise<void>;
        handlePlayerDisconnect?: (
          env: {
            body: { type: string; userId: string };
            matchId: string;
          },
          owner: { fence: number; leaseValue: string },
          server: Server,
        ) => Promise<string>;
      };
      return setSideEffects;
    }

    it("publishAnswerResult routes the canonical ANSWER_RESULT to the per-player channel", () => {
      const emit = vi.fn();
      const to = vi.fn().mockReturnValue({ emit });
      const server = { to } as unknown as Server;
      const side = captureSideEffects();

      side.publishAnswerResult(
        { body: { userId: "p1" } } as any,
        "r1",
        { submissionId: "sub-1", isCorrect: true, responseTimeMs: 200 },
        3,
        server,
      );

      expect(emit).toHaveBeenCalledWith(
        ServerEvent.ANSWER_RESULT,
        expect.objectContaining({
          userId: "p1",
          submissionId: "sub-1",
          isCorrect: true,
          roundNo: 3,
        }),
      );
    });

    it("checkEarlyTermination delegates to MatchRoundRunner.checkEarlyTermination", async () => {
      const side = captureSideEffects();
      const spy = vi
        .spyOn((service as any).roundRunner, "checkEarlyTermination")
        .mockResolvedValue(undefined);

      await side.checkEarlyTermination("m1", "r1", mockServer);
      expect(spy).toHaveBeenCalledWith("m1", "r1", mockServer);
    });

    it("handlePlayerDisconnect returns APPLIED for a non-disconnect envelope (defensive guard)", async () => {
      const side = captureSideEffects();
      const outcome = await side.handlePlayerDisconnect!(
        { matchId: "m1", body: { type: "submit_answer", userId: "p1" } } as any,
        { fence: 1, leaseValue: "node-a:1" },
        mockServer,
      );
      expect(outcome).toBe("APPLIED");
    });

    it("handlePlayerDisconnect returns APPLIED when the runner reports APPLIED", async () => {
      const side = captureSideEffects();
      vi.spyOn(
        (service as any).roundRunner,
        "handlePlayerDisconnect",
      ).mockResolvedValue("APPLIED");

      const outcome = await side.handlePlayerDisconnect!(
        {
          matchId: "m1",
          body: { type: "player_disconnect", userId: "p1" },
        } as any,
        { fence: 1, leaseValue: "node-a:1" },
        mockServer,
      );
      expect(outcome).toBe("APPLIED");
    });

    it("handlePlayerDisconnect returns APPLIED when the runner reports NOOP (ackable no-op)", async () => {
      const side = captureSideEffects();
      vi.spyOn(
        (service as any).roundRunner,
        "handlePlayerDisconnect",
      ).mockResolvedValue("NOOP");

      const outcome = await side.handlePlayerDisconnect!(
        {
          matchId: "m1",
          body: { type: "player_disconnect", userId: "p1" },
        } as any,
        { fence: 1, leaseValue: "node-a:1" },
        mockServer,
      );
      expect(outcome).toBe("APPLIED");
    });

    it("handlePlayerDisconnect returns RETRY for a non-canonical outcome (lease lost mid-apply)", async () => {
      const side = captureSideEffects();
      vi.spyOn(
        (service as any).roundRunner,
        "handlePlayerDisconnect",
      ).mockResolvedValue("RETRY");
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => undefined);

      const outcome = await side.handlePlayerDisconnect!(
        {
          matchId: "m1",
          body: { type: "player_disconnect", userId: "p1" },
        } as any,
        { fence: 1, leaseValue: "node-a:1" },
        mockServer,
      );
      expect(outcome).toBe("RETRY");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("non-canonical outcome"),
      );
    });

    it("handlePlayerDisconnect returns RETRY when the runner throws (no XACK, entry stays pending)", async () => {
      const side = captureSideEffects();
      vi.spyOn(
        (service as any).roundRunner,
        "handlePlayerDisconnect",
      ).mockRejectedValue(new Error("apply-boom"));
      const warnSpy = vi
        .spyOn((service as any).logger, "warn")
        .mockImplementation(() => undefined);

      const outcome = await side.handlePlayerDisconnect!(
        {
          matchId: "m1",
          body: { type: "player_disconnect", userId: "p1" },
        } as any,
        { fence: 1, leaseValue: "node-a:1" },
        mockServer,
      );
      expect(outcome).toBe("RETRY");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("apply failed"),
      );
    });
  });

  describe("MatchRoundRunner facades", () => {
    it("cancelMatchLoop / isMatchFinishing delegate to the runner", () => {
      const cancel = vi
        .spyOn((service as any).roundRunner, "cancelMatchLoop")
        .mockImplementation(() => undefined);
      const isFinishing = vi
        .spyOn((service as any).roundRunner, "isMatchFinishing")
        .mockReturnValue(true);

      service.cancelMatchLoop("m1");
      service.isMatchFinishing("m1");

      expect(cancel).toHaveBeenCalledWith("m1");
      expect(isFinishing).toHaveBeenCalledWith("m1");
    });

    it("handlePlayerDiscard delegate ignores the return value (fire-and-forget)", async () => {
      const spy = vi
        .spyOn((service as any).roundRunner, "handlePlayerDisconnect")
        .mockResolvedValue("APPLIED");

      await service.handlePlayerDisconnect("m1", "p1", mockServer);
      expect(spy).toHaveBeenCalledWith("m1", "p1", mockServer);
    });

    it("handleMatchPlayerLeft delegates with the default reason=LEFT", async () => {
      const spy = vi
        .spyOn((service as any).roundRunner, "handleMatchPlayerLeft")
        .mockResolvedValue(undefined);

      await service.handleMatchPlayerLeft("m1", "r1", "p1", mockServer);
      expect(spy).toHaveBeenCalledWith("m1", "r1", "p1", mockServer, "LEFT");
    });

    it("handleMatchPlayerLeft passes an explicit STALE reason", async () => {
      const spy = vi
        .spyOn((service as any).roundRunner, "handleMatchPlayerLeft")
        .mockResolvedValue(undefined);

      await service.handleMatchPlayerLeft(
        "m1",
        "r1",
        "p1",
        mockServer,
        "STALE",
      );
      expect(spy).toHaveBeenCalledWith("m1", "r1", "p1", mockServer, "STALE");
    });

    it("checkEarlyTermination delegates to the runner", async () => {
      const spy = vi
        .spyOn((service as any).roundRunner, "checkEarlyTermination")
        .mockResolvedValue(undefined);

      await service.checkEarlyTermination("m1", "r1", mockServer);
      expect(spy).toHaveBeenCalledWith("m1", "r1", mockServer);
    });
  });

  describe("setServer also wires matchOwnership.setServer (B3b boot recovery)", () => {
    it("forwards the server to matchOwnership so it can drain buffered recovery", () => {
      const ownership = (service as any).matchOwnership;
      const setServerSpy = vi.spyOn(ownership, "setServer");

      service.setServer(mockServer);

      expect(setServerSpy).toHaveBeenCalledWith(mockServer);
      // And the server field is populated.
      expect((service as any).server).toBe(mockServer);
    });
  });

  describe("constructor wiring: setRecoveryDeps.resumeMatchLoop", () => {
    // Line 145: the recovery resume callback must register the match on
    // the owner command consumer BEFORE delegating to the round runner, so
    // forwarded answers stranded in the failover gap are drained on takeover.
    function captureResumeMatchLoop(): (
      matchId: string,
      hydratedSm: unknown,
      roomId: string,
      server: Server,
    ) => Promise<void> {
      const ownership = (service as any).matchOwnership;
      const setRecoveryDeps = ownership.setRecoveryDeps as ReturnType<
        typeof vi.fn
      >;
      const deps = setRecoveryDeps.mock.calls[0][0] as {
        resumeMatchLoop: (
          matchId: string,
          hydratedSm: unknown,
          roomId: string,
          server: Server,
        ) => Promise<void>;
      };
      return deps.resumeMatchLoop;
    }

    it("registers the match on the command channel BEFORE resuming the round runner", async () => {
      const callOrder: string[] = [];
      const matchCommand = (service as any).matchCommand;
      vi.mocked(matchCommand.registerMatch).mockImplementation(async () => {
        callOrder.push("registerMatch");
      });
      vi.spyOn(
        (service as any).roundRunner,
        "resumeMatchLoop",
      ).mockImplementation(async () => {
        callOrder.push("roundRunner.resumeMatchLoop");
      });

      const resume = captureResumeMatchLoop();
      await resume("m-takeover", { fake: "sm" }, "r-takeover", mockServer);

      expect(matchCommand.registerMatch).toHaveBeenCalledWith(
        "m-takeover",
        mockServer,
      );
      // Order: registerMatch MUST run before the round runner so the
      // command consumer is live before any forwarded answer lands.
      expect(callOrder).toEqual([
        "registerMatch",
        "roundRunner.resumeMatchLoop",
      ]);
    });
  });

  describe("ROOM_STOP_RUNTIME_CHANNEL subscription", () => {
    it("subscribes on init, stops local runtime on valid message, and unsubscribes on destroy", async () => {
      const redis = createMockRedisService();
      const ownership = {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi.fn().mockReturnValue([]),
      };
      const matchCommand = createMockMatchCommand();
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        createMockPrismaService() as any,
        new LobbyCountdownService(roomService, redis as any),
        ownership as any,
        matchCommand as any,
        redis as any,
      );
      const stopSpy = vi.spyOn(svc, "stopRoomRuntime").mockResolvedValue();

      svc.onModuleInit();
      await Promise.resolve();

      expect(redis.subscribe).toHaveBeenCalledWith(
        "room:runtime:stop",
        expect.any(Function),
      );
      const handler = redis.subscribe.mock.calls[0][1] as (
        raw: string,
      ) => Promise<void>;

      await handler(
        JSON.stringify({ roomId: "r-remote", matchId: "m-remote" }),
      );
      expect(stopSpy).toHaveBeenCalledWith("r-remote", "m-remote");

      await handler("not-json");
      await handler(JSON.stringify({ roomId: "", matchId: "m-bad" }));
      await handler(JSON.stringify({ roomId: "r-ok", matchId: 123 }));
      expect(stopSpy).toHaveBeenCalledTimes(1);

      await svc.onModuleDestroy();
      expect(redis.unsubscribe).toHaveBeenCalledWith(
        "room:runtime:stop",
        handler,
      );
    });

    it("does not cancel an in-flight natural finish on remote stop message", async () => {
      const redis = createMockRedisService();
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        createMockPrismaService() as any,
        new LobbyCountdownService(roomService, redis as any),
        {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue([]),
        } as any,
        createMockMatchCommand() as any,
        redis as any,
      );
      const stopSpy = vi.spyOn(svc, "stopRoomRuntime").mockResolvedValue();
      const clearSpy = vi
        .spyOn((svc as any).lobbyCountdown, "clearCountdown")
        .mockResolvedValue();
      vi.spyOn((svc as any).roundRunner, "isMatchFinishing").mockReturnValue(
        true,
      );

      svc.onModuleInit();
      await Promise.resolve();
      const handler = redis.subscribe.mock.calls[0][1] as (
        raw: string,
      ) => Promise<void>;

      await handler(JSON.stringify({ roomId: "r-nat", matchId: "m-nat" }));
      expect(stopSpy).not.toHaveBeenCalled();
      expect(clearSpy).toHaveBeenCalledWith("r-nat");
      await svc.onModuleDestroy();
    });

    it("reconciles owned matches already marked FINISHED in Postgres after subscribing", async () => {
      const redis = createMockRedisService();
      const prisma = {
        ...createMockPrismaService(),
        match: {
          findMany: vi.fn().mockResolvedValue([
            { id: "m-finished", roomId: "r-finished" },
            { id: "m-finishing", roomId: "r-finishing" },
          ]),
        },
      };
      const ownership = {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi
          .fn()
          .mockReturnValue(["m-finished", "m-finishing"]),
      };
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        prisma as any,
        new LobbyCountdownService(roomService, redis as any),
        ownership as any,
        createMockMatchCommand() as any,
        redis as any,
      );
      vi.spyOn((svc as any).roundRunner, "isMatchFinishing").mockImplementation(
        (id: string) => id === "m-finishing",
      );
      const stopSpy = vi.spyOn(svc, "stopRoomRuntime").mockResolvedValue();

      svc.onModuleInit();
      await new Promise((resolve) => setImmediate(resolve));

      expect(prisma.match.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ["m-finished", "m-finishing"] },
          status: "FINISHED",
        },
        select: { id: true, roomId: true },
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith("r-finished", "m-finished");
      await svc.onModuleDestroy();
    });

    it("retries subscribe after failure and cancels pending retry on destroy", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService();
        redis.subscribe
          .mockRejectedValueOnce(new Error("redis down"))
          .mockResolvedValueOnce(undefined);
        const svc = new GameLoopService(
          matchService,
          questionService,
          roomService,
          createMockPrismaService() as any,
          new LobbyCountdownService(roomService, redis as any),
          {
            ...createMockMatchOwnership(),
            getOwnedMatchIds: vi.fn().mockReturnValue([]),
          } as any,
          createMockMatchCommand() as any,
          redis as any,
        );

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(redis.subscribe).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(redis.subscribe).toHaveBeenCalledTimes(2);

        await svc.onModuleDestroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("re-runs reconcileOwnedMatches when the subscriber reconnects after initial subscribe", async () => {
      let readyListener: (() => void) | undefined;
      const dispose = vi.fn();
      const redis = {
        ...createMockRedisService(),
        onSubscriberReady: vi.fn((cb: () => void) => {
          readyListener = cb;
          return dispose;
        }),
      };
      const prisma = {
        ...createMockPrismaService(),
        match: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: "m-missed", roomId: "r-missed" }]),
        },
      };
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        prisma as any,
        new LobbyCountdownService(roomService, redis as any),
        {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue(["m-missed"]),
        } as any,
        createMockMatchCommand() as any,
        redis as any,
      );
      const stopSpy = vi.spyOn(svc, "stopRoomRuntime").mockResolvedValue();

      svc.onModuleInit();
      await new Promise((resolve) => setImmediate(resolve));
      expect(prisma.match.findMany).toHaveBeenCalledTimes(1);
      expect(stopSpy).not.toHaveBeenCalled();

      readyListener?.();
      await new Promise((resolve) => setImmediate(resolve));
      expect(prisma.match.findMany).toHaveBeenCalledTimes(2);
      expect(stopSpy).toHaveBeenCalledWith("r-missed", "m-missed");

      await svc.onModuleDestroy();
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("isolates per-match failures and retries reconcile until all succeed", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService();
        const prisma = {
          ...createMockPrismaService(),
          match: {
            findMany: vi
              .fn()
              .mockRejectedValueOnce(new Error("db hiccup"))
              .mockResolvedValueOnce([
                { id: "m1", roomId: "r1" },
                { id: "m2", roomId: "r2" },
              ])
              .mockResolvedValueOnce([{ id: "m1", roomId: "r1" }]),
          },
        };
        const svc = new GameLoopService(
          matchService,
          questionService,
          roomService,
          prisma as any,
          new LobbyCountdownService(roomService, redis as any),
          {
            ...createMockMatchOwnership(),
            getOwnedMatchIds: vi.fn().mockReturnValue(["m1", "m2"]),
          } as any,
          createMockMatchCommand() as any,
          redis as any,
        );
        const stopSpy = vi
          .spyOn(svc, "stopRoomRuntime")
          .mockRejectedValueOnce(new Error("m1 stop failed"))
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(undefined);

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(1);

        // Retry after findMany failure -> processes both m1 (fails) and m2 (succeeds)
        await vi.advanceTimersByTimeAsync(5_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(2);
        expect(stopSpy).toHaveBeenCalledWith("r1", "m1");
        expect(stopSpy).toHaveBeenCalledWith("r2", "m2");

        // Retry after m1 failure -> succeeds; no further retry scheduled
        await vi.advanceTimersByTimeAsync(5_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(3);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(3);

        await svc.onModuleDestroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("still cancels match loop, releases lease, and disposes stream when clearCountdown throws", async () => {
      const redis = createMockRedisService();
      const ownership = createMockMatchOwnership();
      const matchCommand = createMockMatchCommand();
      const countdown = new LobbyCountdownService(roomService, redis as any);
      vi.spyOn(countdown, "clearCountdown").mockRejectedValueOnce(
        new Error("countdown redis error"),
      );
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        createMockPrismaService() as any,
        countdown,
        ownership as any,
        matchCommand as any,
        redis as any,
      );
      const cancelSpy = vi.spyOn((svc as any).roundRunner, "cancelMatchLoop");

      await expect(svc.stopRoomRuntime("r-err", "m-err")).rejects.toThrow(
        "countdown redis error",
      );

      expect(cancelSpy).toHaveBeenCalledWith("m-err");
      expect(ownership.release).toHaveBeenCalledWith("m-err");
      expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m-err");
      expect(matchCommand.disposeStream).toHaveBeenCalledWith("m-err");
    });
  });

  describe("ROOM_STOP_RUNTIME lifecycle edge cases", () => {
    function buildStopService(opts: {
      redis?: any;
      prisma?: any;
      ownership?: any;
      matchCommand?: any;
      countdown?: LobbyCountdownService;
    }) {
      const redis = opts.redis ?? (createMockRedisService() as any);
      const prisma = opts.prisma ?? (createMockPrismaService() as any);
      const ownership = opts.ownership ?? {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi.fn().mockReturnValue([]),
      };
      const matchCommand = opts.matchCommand ?? createMockMatchCommand();
      const countdown =
        opts.countdown ?? new LobbyCountdownService(roomService, redis as any);
      const svc = new GameLoopService(
        matchService,
        questionService,
        roomService,
        prisma,
        countdown,
        ownership as any,
        matchCommand as any,
        redis as any,
      );
      return { svc, redis, prisma, ownership, matchCommand, countdown };
    }

    it("tolerates a redis service without onSubscriberReady", async () => {
      const redis = createMockRedisService() as any;
      delete redis.onSubscriberReady;
      const { svc } = buildStopService({ redis });

      svc.onModuleInit();
      await new Promise((resolve) => setImmediate(resolve));

      expect(redis.subscribe).toHaveBeenCalledTimes(1);
      await svc.onModuleDestroy();
      expect(redis.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("disposes a previous subscriber-ready listener when onModuleInit runs twice", async () => {
      const dispose = vi.fn();
      const redis = {
        ...createMockRedisService(),
        onSubscriberReady: vi.fn(() => dispose),
      };
      const { svc } = buildStopService({ redis });

      svc.onModuleInit();
      svc.onModuleInit();
      expect(dispose).toHaveBeenCalledTimes(1);

      await new Promise((resolve) => setImmediate(resolve));
      await svc.onModuleDestroy();
      expect(dispose).toHaveBeenCalledTimes(2);
    });

    it("clears a pending subscribe retry timer and logs unsubscribe failures on destroy", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService() as any;
        redis.subscribe.mockRejectedValueOnce(new Error("sub down"));
        redis.unsubscribe.mockRejectedValueOnce(new Error("unsub boom"));
        const { svc } = buildStopService({ redis });
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(redis.subscribe).toHaveBeenCalledTimes(1);

        await svc.onModuleDestroy();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("unsub boom"),
        );

        await vi.advanceTimersByTimeAsync(10_000);
        expect(redis.subscribe).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears a pending reconcile retry timer on destroy and handles non-Error unsubscribe", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService() as any;
        redis.unsubscribe.mockRejectedValueOnce("unsub string");
        const prisma = {
          ...createMockPrismaService(),
          match: { findMany: vi.fn().mockRejectedValue(new Error("db down")) },
        };
        const ownership = {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
        };
        const { svc } = buildStopService({ redis, prisma, ownership });
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(1);

        await svc.onModuleDestroy();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("unsub string"),
        );

        await vi.advanceTimersByTimeAsync(10_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("unsubscribes and skips reconcile when destroyed while subscribe is in flight, and skips subscribe when already destroyed", async () => {
      const redis = createMockRedisService() as any;
      const prisma = {
        ...createMockPrismaService(),
        match: { findMany: vi.fn().mockResolvedValue([]) },
      };
      const ownership = {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
      };
      const { svc } = buildStopService({ redis, prisma, ownership });

      // Already-destroyed service must not attempt subscribe.
      (svc as any).isDestroyed = true;
      await (svc as any).subscribeToRoomStopChannel();
      expect(redis.subscribe).not.toHaveBeenCalled();
      await (svc as any).runReconcileWithRetry();
      expect(prisma.match.findMany).not.toHaveBeenCalled();

      // In-flight subscribe resolves after destroy -> immediate cleanup unsubscribe.
      const ownership2 = {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
      };
      const prisma2 = {
        ...createMockPrismaService(),
        match: { findMany: vi.fn().mockResolvedValue([]) },
      };
      const { svc: svc2, redis: redis2 } = buildStopService({
        ownership: ownership2,
        prisma: prisma2,
      });
      let resolveSubscribe!: () => void;
      redis2.subscribe.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSubscribe = resolve;
          }),
      );
      svc2.onModuleInit();
      await svc2.onModuleDestroy();
      expect(redis2.unsubscribe).toHaveBeenCalledTimes(1);

      resolveSubscribe();
      await new Promise((resolve) => setImmediate(resolve));
      expect(redis2.unsubscribe).toHaveBeenCalledTimes(2);
      expect(prisma2.match.findMany).not.toHaveBeenCalled();
    });

    it("logs non-Error subscribe failures and retries", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService() as any;
        redis.subscribe
          .mockRejectedValueOnce("sub string")
          .mockResolvedValueOnce(undefined);
        const { svc } = buildStopService({ redis });
        const warnSpy = vi.spyOn((svc as any).logger, "warn");

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("sub string"),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        expect(redis.subscribe).toHaveBeenCalledTimes(2);
        await svc.onModuleDestroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears a scheduled reconcile retry when a subscriber-ready reconcile succeeds", async () => {
      vi.useFakeTimers();
      try {
        let readyListener: (() => void) | undefined;
        const redis = {
          ...createMockRedisService(),
          onSubscriberReady: vi.fn((cb: () => void) => {
            readyListener = cb;
            return () => undefined;
          }),
        };
        const prisma = {
          ...createMockPrismaService(),
          match: {
            findMany: vi
              .fn()
              .mockRejectedValueOnce(new Error("db hiccup"))
              .mockResolvedValueOnce([]),
          },
        };
        const ownership = {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
        };
        const { svc } = buildStopService({ redis, prisma, ownership });

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(1);

        readyListener?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(2);

        // Retry timer scheduled by the first failure must have been cleared.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(2);
        await svc.onModuleDestroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("ignores non-object payloads, handles countdown clear failures, and logs stop failures", async () => {
      const redis = createMockRedisService() as any;
      const { svc, countdown } = buildStopService({ redis });
      const warnSpy = vi.spyOn((svc as any).logger, "warn");
      const errorSpy = vi.spyOn((svc as any).logger, "error");
      const isFinishingSpy = vi
        .spyOn((svc as any).roundRunner, "isMatchFinishing")
        .mockReturnValue(true);
      vi.spyOn(countdown, "clearCountdown")
        .mockRejectedValueOnce(new Error("clear boom"))
        .mockRejectedValueOnce("clear string");

      svc.onModuleInit();
      await Promise.resolve();
      const handler = redis.subscribe.mock.calls[0][1] as (
        raw: string,
      ) => Promise<void>;

      await handler(JSON.stringify(null));

      const naturalPayload = JSON.stringify({
        roomId: "r-nat",
        matchId: "m-nat",
        terminatedAt: 12345,
      });
      await handler(naturalPayload);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("clear boom"),
      );
      await handler(naturalPayload);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("clear string"),
      );

      isFinishingSpy.mockReturnValue(false);
      const stopSpy = vi
        .spyOn(svc, "stopRoomRuntime")
        .mockRejectedValueOnce(new Error("stop boom"))
        .mockRejectedValueOnce("stop string");
      await handler(JSON.stringify({ roomId: "r-stop", matchId: "m-stop" }));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("stop boom"),
      );
      await handler(JSON.stringify({ roomId: "r-stop2", matchId: null }));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("stop string"),
      );
      expect(stopSpy).toHaveBeenNthCalledWith(1, "r-stop", "m-stop");
      expect(stopSpy).toHaveBeenNthCalledWith(2, "r-stop2", null);

      await svc.onModuleDestroy();
    });

    it("logs non-Error reconciliation query and stop failures", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService() as any;
        const prisma = {
          ...createMockPrismaService(),
          match: {
            findMany: vi
              .fn()
              .mockRejectedValueOnce("find string")
              .mockResolvedValueOnce([{ id: "m1", roomId: "r1" }]),
          },
        };
        const ownership = {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
        };
        const { svc } = buildStopService({ redis, prisma, ownership });
        const warnSpy = vi.spyOn((svc as any).logger, "warn");
        const errorSpy = vi.spyOn((svc as any).logger, "error");
        vi.spyOn(svc, "stopRoomRuntime").mockRejectedValueOnce(
          "reconcile stop string",
        );

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("find string"),
        );

        await vi.advanceTimersByTimeAsync(5_000);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining("reconcile stop string"),
        );
        await svc.onModuleDestroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("captures ownership release and stream disposal failures while still running cleanup", async () => {
      const redis = createMockRedisService() as any;
      const ownership = createMockMatchOwnership();
      const matchCommand = createMockMatchCommand();
      ownership.release.mockRejectedValueOnce(new Error("release boom"));
      matchCommand.disposeStream.mockRejectedValueOnce(
        new Error("dispose boom"),
      );
      const { svc } = buildStopService({ redis, ownership, matchCommand });

      await expect(svc.stopRoomRuntime("r1", "m1")).rejects.toThrow(
        "release boom",
      );
      expect(matchCommand.deregisterMatch).toHaveBeenCalledWith("m1");
      expect(matchCommand.disposeStream).toHaveBeenCalledWith("m1");

      // Non-Error dispose failure with an earlier Error from clearCountdown
      // keeps the first error.
      const {
        svc: svc2,
        redis: redis2,
        ownership: ownership2,
        matchCommand: matchCommand2,
        countdown: countdown2,
      } = buildStopService({});
      vi.spyOn(countdown2, "clearCountdown").mockRejectedValueOnce(
        "countdown string",
      );
      matchCommand2.disposeStream.mockRejectedValueOnce("dispose string");
      await expect(svc2.stopRoomRuntime("r2", "m2")).rejects.toBe(
        "countdown string",
      );
      expect(ownership2.release).toHaveBeenCalledWith("m2");
      expect(matchCommand2.disposeStream).toHaveBeenCalledWith("m2");
      expect(redis2.unsubscribe).not.toHaveBeenCalled();
    });

    it("schedules periodic reconciliation after success and skips T0 eviction when natural finish is in flight", async () => {
      vi.useFakeTimers();
      try {
        const redis = createMockRedisService() as any;
        const prisma = {
          ...createMockPrismaService(),
          match: {
            findMany: vi.fn().mockResolvedValue([]),
          },
        };
        const ownership = {
          ...createMockMatchOwnership(),
          getOwnedMatchIds: vi.fn().mockReturnValue(["m1"]),
        };
        const { svc } = buildStopService({ redis, prisma, ownership });

        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(0);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(2);

        await svc.onModuleDestroy();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(prisma.match.findMany).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }

      const { svc } = buildStopService({});
      vi.spyOn((svc as any).roundRunner, "isMatchFinishing").mockReturnValue(
        true,
      );
      vi.mocked(matchService.evictStateMachine).mockClear();
      await svc.stopRoomRuntime("r-fin", "m-fin");
      expect(matchService.evictStateMachine).not.toHaveBeenCalled();
    });

    it("does not cancel loop, release lease, deregister, or dispose stream when natural finish starts during clearCountdown", async () => {
      let resolveClear!: () => void;
      const clearCountdown = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveClear = resolve;
          }),
      );
      const cancelMatchLoop = vi.fn();
      const release = vi.fn().mockResolvedValue(undefined);
      const deregisterMatch = vi.fn();
      const disposeStream = vi.fn().mockResolvedValue(undefined);
      const ownership = {
        ...createMockMatchOwnership(),
        release,
      };
      const { svc } = buildStopService({ ownership });
      (svc as any).lobbyCountdown.clearCountdown = clearCountdown;
      (svc as any).roundRunner.cancelMatchLoop = cancelMatchLoop;
      let finishing = false;
      vi.spyOn((svc as any).roundRunner, "isMatchFinishing").mockImplementation(
        () => finishing,
      );
      (svc as any).matchCommand = {
        registerMatch: vi.fn(),
        deregisterMatch,
        disposeStream,
      };

      const stopPromise = svc.stopRoomRuntime("r-race", "m-race");
      finishing = true;
      resolveClear();
      await stopPromise;

      expect(cancelMatchLoop).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(deregisterMatch).not.toHaveBeenCalled();
      expect(disposeStream).not.toHaveBeenCalled();
      expect(matchService.evictStateMachine).not.toHaveBeenCalled();
    });

    it("stops reconciling owned matches immediately if destroyed while findMany is in flight", async () => {
      let resolveFindMany!: (
        rows: Array<{ id: string; roomId: string }>,
      ) => void;
      const prisma = {
        match: {
          findMany: vi.fn(
            () =>
              new Promise<Array<{ id: string; roomId: string }>>((resolve) => {
                resolveFindMany = resolve;
              }),
          ),
        },
      };
      const ownership = {
        ...createMockMatchOwnership(),
        getOwnedMatchIds: vi.fn().mockReturnValue(["m-late"]),
      };
      const { svc } = buildStopService({ prisma, ownership });
      const stopSpy = vi.spyOn(svc, "stopRoomRuntime");

      const reconcilePromise = (svc as any).reconcileOwnedMatches();
      await svc.onModuleDestroy();
      resolveFindMany([{ id: "m-late", roomId: "r-late" }]);
      await reconcilePromise;

      expect(stopSpy).not.toHaveBeenCalled();
    });

    it("aborts forceStartRoomMatch without creating match or reverting room when assertCanLaunch throws", async () => {
      const { svc } = buildStopService({});
      const createMatch = vi.fn();
      const updateRoomStatus = vi.fn();
      const getRoom = vi.fn().mockResolvedValueOnce({
        id: "r-guard",
        hostId: "u1",
        status: RoomStatus.WAITING,
        players: [{ userId: "u1" }, { userId: "u2" }],
      });
      (svc as any).roomService = {
        ...roomService,
        getRoom,
        updateRoomStatus,
      };
      (svc as any).matchService = {
        ...matchService,
        createMatch,
      };

      await expect(
        svc.forceStartRoomMatch("r-guard", {} as any, {
          assertCanLaunch: () => {
            throw new Error("batch lease lost");
          },
        }),
      ).rejects.toThrow("batch lease lost");

      expect(createMatch).not.toHaveBeenCalled();
      expect(updateRoomStatus).not.toHaveBeenCalled();
    });

    it("still reverts room status to WAITING when assertCanLaunch passes and createMatch fails", async () => {
      const { svc } = buildStopService({});
      const updateRoomStatus = vi.fn().mockResolvedValue({});
      const createMatch = vi.fn().mockRejectedValueOnce(new Error("db down"));
      (svc as any).roomService = {
        ...roomService,
        getRoom: vi.fn().mockResolvedValueOnce({
          id: "r-revert",
          hostId: "u1",
          status: RoomStatus.WAITING,
          players: [{ userId: "u1" }, { userId: "u2" }],
        }),
        updateRoomStatus,
      };
      (svc as any).matchService = { ...matchService, createMatch };
      (svc as any).prisma = {
        $transaction: vi.fn(async (fn: any) =>
          fn({
            $queryRaw: vi.fn().mockResolvedValue([
              {
                id: "r-revert",
                status: RoomStatus.WAITING,
                currentMatchId: null,
                hostId: "u1",
              },
            ]),
            room: { update: vi.fn().mockResolvedValue({}) },
          }),
        ),
      };

      await expect(
        svc.forceStartRoomMatch(
          "r-revert",
          { to: () => ({ emit: vi.fn() }) } as any,
          {
            assertCanLaunch: () => {},
          },
        ),
      ).rejects.toThrow("db down");

      expect(updateRoomStatus).toHaveBeenCalledWith(
        "r-revert",
        RoomStatus.WAITING,
        null,
      );
    });

    it("still releases ownership and deletes orphaned match when disposeStream throws during launch rollback", async () => {
      const release = vi.fn().mockResolvedValue(undefined);
      const deleteMatch = vi.fn().mockResolvedValue({});
      const { svc } = buildStopService({
        ownership: { ...createMockMatchOwnership(), release },
        prisma: { match: { delete: deleteMatch } },
      });
      (svc as any).matchCommand = {
        registerMatch: vi.fn(),
        deregisterMatch: vi.fn(),
        disposeStream: vi.fn().mockRejectedValueOnce(new Error("stream boom")),
      };
      (svc as any).roundRunner.cancelMatchLoop = vi.fn();

      await (svc as any).cleanupOrphanedMatch(
        { id: "m-orphan" },
        "r-orphan",
        true,
      );

      expect(release).toHaveBeenCalledWith("m-orphan");
      expect(matchService.cleanupMatchRedisState).toHaveBeenCalledWith(
        "m-orphan",
        { preserveIfOwned: true },
      );
      expect(matchService.evictStateMachine).toHaveBeenCalledWith("m-orphan");
      expect(deleteMatch).toHaveBeenCalledWith({ where: { id: "m-orphan" } });
    });

    it("cleans up Redis bootstrap state before releasing ownership and evicts T0 state machine even when Redis cleanup throws", async () => {
      const order: string[] = [];
      const release = vi.fn(async () => {
        order.push("release");
      });
      const deleteMatch = vi.fn(async () => {
        order.push("deleteMatch");
        return {};
      });
      const cleanupMatchRedisState = vi.fn(async () => {
        order.push("cleanupRedis");
        throw new Error("redis down");
      });
      const evictStateMachine = vi.fn(() => {
        order.push("evictT0");
      });
      const { svc } = buildStopService({
        ownership: { ...createMockMatchOwnership(), release },
        prisma: { match: { delete: deleteMatch } },
      });
      (svc as any).matchService = {
        ...matchService,
        cleanupMatchRedisState,
        evictStateMachine,
      };
      (svc as any).matchCommand = {
        registerMatch: vi.fn(),
        deregisterMatch: vi.fn(),
        disposeStream: vi.fn().mockResolvedValue(undefined),
      };
      (svc as any).roundRunner.cancelMatchLoop = vi.fn();

      await (svc as any).cleanupOrphanedMatch(
        { id: "m-owned-orphan" },
        "r-orphan",
        true,
      );

      expect(order).toEqual([
        "cleanupRedis",
        "evictT0",
        "release",
        "deleteMatch",
      ]);
      expect(cleanupMatchRedisState).toHaveBeenCalledWith("m-owned-orphan", {
        preserveIfOwned: true,
      });
      expect(evictStateMachine).toHaveBeenCalledWith("m-owned-orphan");
      expect(release).toHaveBeenCalledWith("m-owned-orphan");
      expect(deleteMatch).toHaveBeenCalledWith({
        where: { id: "m-owned-orphan" },
      });
    });

    it("does not call createMatch when lease is lost while getRoom is pending", async () => {
      const { svc } = buildStopService({});
      let resolveRoom!: (room: unknown) => void;
      const createMatch = vi.fn();
      (svc as any).roomService = {
        ...roomService,
        getRoom: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveRoom = resolve;
            }),
        ),
      };
      (svc as any).matchService = { ...matchService, createMatch };

      let leaseHeld = true;
      const promise = svc.forceStartRoomMatch("r-pending", {} as any, {
        assertCanLaunch: () => {
          if (!leaseHeld) {
            throw new Error("lease lost during getRoom");
          }
        },
      });
      leaseHeld = false;
      resolveRoom({
        id: "r-pending",
        hostId: "u1",
        status: RoomStatus.WAITING,
        players: [{ userId: "u1" }, { userId: "u2" }],
      });

      await expect(promise).rejects.toThrow("lease lost during getRoom");
      expect(createMatch).not.toHaveBeenCalled();
    });
  });
});

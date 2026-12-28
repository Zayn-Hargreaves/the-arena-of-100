import { describe, it, expect, vi, beforeEach } from "vitest";
import { MatchmakingService } from "./matchmaking.service";
import type { MatchmakingQueueStore } from "./matchmaking-queue.store";
import type { PrismaService } from "../prisma/prisma.service";
import { MATCHMAKING_CONFIG } from "@arena/shared";

describe("MatchmakingService", () => {
  let service: MatchmakingService;
  let mockQueueStore: any;
  let mockPrisma: any;

  beforeEach(() => {
    mockQueueStore = {
      addTicket: vi.fn().mockResolvedValue(undefined),
      addTicketIfLatest: vi.fn().mockResolvedValue(true),
      nextJoinSeq: vi.fn().mockResolvedValue(1),
      removeTicket: vi.fn().mockResolvedValue(true),
      getTicket: vi.fn().mockResolvedValue(null),
      getQueueCount: vi.fn().mockResolvedValue(3),
      isResetInProgress: vi.fn().mockResolvedValue(false),
      acquireResetLock: vi.fn().mockResolvedValue(true),
      releaseResetLock: vi.fn().mockResolvedValue(true),
      renewResetLock: vi.fn().mockResolvedValue(true),
      hasActiveWorkerBatches: vi.fn().mockResolvedValue(true),
    };

    mockPrisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ elo: 1400 }),
      },
    };

    service = new MatchmakingService(
      mockQueueStore as unknown as MatchmakingQueueStore,
      mockPrisma as unknown as PrismaService,
    );
  });

  it("joins queue with provided ELO", async () => {
    mockQueueStore.getTicket.mockResolvedValueOnce(null).mockResolvedValueOnce({
      userId: "u1",
      username: "Alice",
      elo: 1500,
      socketId: "s1",
      joinedAt: Date.now(),
    });

    const status = await service.joinQueue(
      { id: "u1", username: "Alice", elo: 1500 },
      "s1",
      "SCIENCE",
    );

    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u1",
        username: "Alice",
        elo: 1500,
        category: "SCIENCE",
        joinSeq: 1,
      }),
    );
    expect(status.isQueued).toBe(true);
  });

  it("joins queue and looks up ELO from DB when missing", async () => {
    mockQueueStore.getTicket.mockResolvedValueOnce(null).mockResolvedValueOnce({
      userId: "u1",
      username: "Alice",
      elo: 1400,
      socketId: "s1",
      joinedAt: Date.now(),
    });

    await service.joinQueue({ id: "u1", username: "Alice" }, "s1");

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: "u1" },
      select: { elo: true },
    });
    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "u1",
        elo: 1400,
        joinSeq: 1,
      }),
    );
  });

  it("leaves queue successfully", async () => {
    const result = await service.leaveQueue("u1");
    expect(mockQueueStore.removeTicket).toHaveBeenCalledWith("u1", undefined);
    expect(result).toBe(true);
  });

  it("leaves queue with socketId verification", async () => {
    const result = await service.leaveQueue("u1", "s1");
    expect(mockQueueStore.removeTicket).toHaveBeenCalledWith("u1", "s1");
    expect(result).toBe(true);
  });

  it("assigns a distinct ticketId on each joinQueue call", async () => {
    await service.joinQueue({ id: "u1", username: "Alice", elo: 1400 }, "s1");
    await service.joinQueue({ id: "u1", username: "Alice", elo: 1400 }, "s2");

    const firstTicket = mockQueueStore.addTicketIfLatest.mock.calls[0][0];
    const secondTicket = mockQueueStore.addTicketIfLatest.mock.calls[1][0];
    expect(firstTicket.ticketId).toEqual(expect.any(String));
    expect(secondTicket.ticketId).toEqual(expect.any(String));
    expect(firstTicket.ticketId).not.toBe(secondTicket.ticketId);
  });

  it("uses client-provided queueAttemptId as ticketId and echoes it in getQueueStatus", async () => {
    mockQueueStore.getTicket.mockResolvedValueOnce(null).mockResolvedValueOnce({
      userId: "u1",
      username: "Alice",
      elo: 1400,
      socketId: "s1",
      joinedAt: Date.now(),
      ticketId: "attempt-123",
    });

    const status = await service.joinQueue(
      { id: "u1", username: "Alice", elo: 1400 },
      "s1",
      "SCIENCE",
      "attempt-123",
    );

    expect(mockQueueStore.addTicketIfLatest).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: "attempt-123", joinSeq: 1 }),
    );
    expect(status.queueAttemptId).toBe("attempt-123");
  });

  it("keeps ticket B and returns B's synced queueAttemptId when an older concurrent joinQueue A writes after B", async () => {
    const tickets = new Map<string, any>();
    let seq = 0;
    let releaseLookupA!: (value: { elo: number }) => void;
    const lookupAGate = new Promise<{ elo: number }>((resolve) => {
      releaseLookupA = resolve;
    });

    mockPrisma.user.findUnique.mockImplementationOnce(() => lookupAGate);
    mockQueueStore.nextJoinSeq.mockImplementation(async () => ++seq);
    mockQueueStore.getTicket.mockImplementation(
      async (userId: string) => tickets.get(userId) ?? null,
    );
    mockQueueStore.addTicketIfLatest.mockImplementation(async (ticket: any) => {
      const existing = tickets.get(ticket.userId);
      if (
        existing &&
        typeof existing.joinSeq === "number" &&
        typeof ticket.joinSeq === "number" &&
        ticket.joinSeq < existing.joinSeq
      ) {
        return false;
      }
      tickets.set(ticket.userId, ticket);
      return true;
    });

    const joinA = service.joinQueue(
      { id: "u1", username: "Alice" },
      "sock-a",
      "ALL",
      "attempt-a",
    );
    await Promise.resolve();

    const statusB = await service.joinQueue(
      { id: "u1", username: "Alice", elo: 1400 },
      "sock-b",
      "SCIENCE",
      "attempt-b",
    );
    expect(statusB.queueAttemptId).toBe("attempt-b");

    releaseLookupA({ elo: 1400 });
    const statusA = await joinA;

    expect(tickets.get("u1")).toMatchObject({
      userId: "u1",
      socketId: "sock-b",
      ticketId: "attempt-b",
      joinSeq: 2,
    });
    expect(statusA.queueAttemptId).toBe("attempt-b");
  });

  it("returns unqueued status with echoed queueAttemptId when addTicketIfLatest rejects and no ticket exists", async () => {
    mockQueueStore.addTicketIfLatest.mockResolvedValueOnce(false);
    mockQueueStore.getTicket.mockResolvedValue(null);
    mockQueueStore.getQueueCount.mockResolvedValue(2);

    const status = await service.joinQueue(
      { id: "u1", username: "Alice", elo: 1400 },
      "sock-stale",
      "ALL",
      "attempt-stale",
    );

    expect(status.isQueued).toBe(false);
    expect(status.queuedAt).toBeNull();
    expect(status.queueAttemptId).toBe("attempt-stale");
    expect(status.playersInQueue).toBe(2);
  });

  it("returns unqueued status when ticket does not exist", async () => {
    mockQueueStore.getTicket.mockResolvedValue(null);
    mockQueueStore.getQueueCount.mockResolvedValue(5);

    const status = await service.getQueueStatus("u1");
    expect(status.isQueued).toBe(false);
    expect(status.queuedAt).toBeNull();
    expect(status.queueAttemptId).toBeNull();
    expect(status.playersInQueue).toBe(5);
    expect(status.estimatedWaitSeconds).toBe(
      Math.floor(MATCHMAKING_CONFIG.MAX_WAIT_TIME_MS / 1000),
    );
  });

  it("rejects joinQueue before querying DB when system reset is in progress", async () => {
    mockQueueStore.isResetInProgress.mockResolvedValueOnce(true);

    await expect(
      service.joinQueue({ id: "u1", username: "Alice" }, "s1"),
    ).rejects.toThrow("System reset in progress");

    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockQueueStore.addTicket).not.toHaveBeenCalled();
  });

  it("forwards reset lock coordination helpers to queueStore", async () => {
    expect(await service.beginSystemReset("tok-reset")).toBe(true);
    expect(mockQueueStore.acquireResetLock).toHaveBeenCalledWith("tok-reset");

    expect(await service.renewSystemReset("tok-reset")).toBe(true);
    expect(mockQueueStore.renewResetLock).toHaveBeenCalledWith("tok-reset");

    expect(await service.hasActiveWorkerBatches()).toBe(true);
    expect(mockQueueStore.hasActiveWorkerBatches).toHaveBeenCalledTimes(1);

    expect(await service.endSystemReset("tok-reset")).toBe(true);
    expect(mockQueueStore.releaseResetLock).toHaveBeenCalledWith("tok-reset");
  });
});

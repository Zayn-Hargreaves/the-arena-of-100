import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { RedisService } from "../redis/redis.service";
import {
  botReservationKey,
  releaseBotReservations,
  releaseBotReservationsBestEffort,
  releaseRoomBotReservations,
  releaseRoomBotReservationsBestEffort,
  reserveAvailableBots,
  roomBotReservationsKey,
} from "./bot-reservation.store";

function createLoggerMock(): Logger {
  return {
    warn: vi.fn(),
  } as unknown as Logger;
}

describe("bot-reservation.store", () => {
  describe("reserveAvailableBots", () => {
    it("returns [] when candidate list is empty or needed <= 0", async () => {
      const redis = { eval: vi.fn() } as unknown as RedisService;

      expect(await reserveAvailableBots(redis, [], "r1", 2)).toEqual([]);
      expect(await reserveAvailableBots(redis, ["b1"], "r1", 0)).toEqual([]);
      expect(await reserveAvailableBots(redis, ["b1"], "r1", -1)).toEqual([]);
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("returns [] when redis.eval does not return an array", async () => {
      const redis = {
        eval: vi.fn().mockResolvedValueOnce(null),
      } as unknown as RedisService;

      const result = await reserveAvailableBots(redis, ["b1"], "r1", 1);
      expect(result).toEqual([]);
    });

    it("filters non-string entries returned by redis.eval", async () => {
      const redis = {
        eval: vi.fn().mockResolvedValueOnce(["b1", 123, null, "b2"]),
      } as unknown as RedisService;

      const result = await reserveAvailableBots(redis, ["b1", "b2"], "r1", 2);
      expect(result).toEqual(["b1", "b2"]);
      expect(redis.eval).toHaveBeenCalledWith(
        expect.any(String),
        [
          roomBotReservationsKey("r1"),
          botReservationKey("b1"),
          botReservationKey("b2"),
        ],
        expect.arrayContaining(["r1", "2", "b1", "b2"]),
      );
    });
  });

  describe("releaseBotReservations", () => {
    it("returns 0 when botIds is empty", async () => {
      const redisWithEval = { eval: vi.fn() } as unknown as RedisService;

      expect(await releaseBotReservations(redisWithEval, [], "r1")).toBe(0);
      expect(redisWithEval.eval).not.toHaveBeenCalled();
    });

    it("returns 0 when redis.eval returns a non-number", async () => {
      const redis = {
        eval: vi.fn().mockResolvedValueOnce("OK"),
      } as unknown as RedisService;

      expect(await releaseBotReservations(redis, ["b1"], "r1")).toBe(0);
    });

    it("returns numeric count from redis.eval", async () => {
      const redis = {
        eval: vi.fn().mockResolvedValueOnce(2),
      } as unknown as RedisService;

      expect(await releaseBotReservations(redis, ["b1", "b2"], "r1")).toBe(2);
    });
  });

  describe("releaseRoomBotReservations", () => {
    it("returns 0 when smembers returns empty or non-array", async () => {
      const redisEmpty = {
        smembers: vi.fn().mockResolvedValueOnce([]),
        eval: vi.fn(),
      } as unknown as RedisService;
      expect(await releaseRoomBotReservations(redisEmpty, "r1")).toBe(0);
      expect(redisEmpty.eval).not.toHaveBeenCalled();

      const redisNonArray = {
        smembers: vi.fn().mockResolvedValueOnce(null),
        eval: vi.fn(),
      } as unknown as RedisService;
      expect(await releaseRoomBotReservations(redisNonArray, "r1")).toBe(0);
      expect(redisNonArray.eval).not.toHaveBeenCalled();
    });
  });

  describe("best-effort wrappers", () => {
    it("releaseBotReservationsBestEffort returns early on empty list and logs on error", async () => {
      const logger = createLoggerMock();
      const redis = {
        eval: vi.fn().mockRejectedValueOnce(new Error("redis down")),
      } as unknown as RedisService;

      await releaseBotReservationsBestEffort(redis, [], "r1", logger);
      expect(redis.eval).not.toHaveBeenCalled();

      await releaseBotReservationsBestEffort(redis, ["b1"], "r1", logger);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("Failed to release 1 bot reservation(s)"),
        expect.any(Error),
      );
    });

    it("releaseRoomBotReservationsBestEffort logs on error without throwing", async () => {
      const logger = createLoggerMock();
      const redis = {
        smembers: vi.fn().mockRejectedValueOnce(new Error("smembers failed")),
        eval: vi.fn(),
      } as unknown as RedisService;

      await releaseRoomBotReservationsBestEffort(redis, "r1", logger);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "Failed to release bot reservations for room r1",
        ),
        expect.any(Error),
      );
    });
  });

  describe("defineCommand / EVALSHA path", () => {
    it("registers and invokes custom commands once per client without calling redis.eval", async () => {
      const client: Record<string, any> = {};
      client.defineCommand = vi.fn((name: string) => {
        client[name] =
          name === "reserveAvailableBots"
            ? vi.fn().mockResolvedValue(["b1"])
            : vi.fn().mockResolvedValue(1);
      });
      const redis = {
        getClient: vi.fn(() => client),
        eval: vi.fn(),
      } as unknown as RedisService;

      expect(await reserveAvailableBots(redis, ["b1"], "r1", 1)).toEqual([
        "b1",
      ]);
      expect(await reserveAvailableBots(redis, ["b1"], "r1", 1)).toEqual([
        "b1",
      ]);
      expect(await releaseBotReservations(redis, ["b1"], "r1")).toBe(1);
      expect(client.defineCommand).toHaveBeenCalledTimes(2);
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it("falls back to redis.eval when getClient returns non-object or defineCommand does not attach method", async () => {
      const redisNullClient = {
        getClient: vi.fn(() => null),
        eval: vi.fn().mockResolvedValueOnce(["b1"]),
      } as unknown as RedisService;
      expect(
        await reserveAvailableBots(redisNullClient, ["b1"], "r1", 1),
      ).toEqual(["b1"]);
      expect(redisNullClient.eval).toHaveBeenCalledTimes(1);

      const brokenClient = { defineCommand: vi.fn() };
      const redisBroken = {
        getClient: vi.fn(() => brokenClient),
        eval: vi.fn().mockResolvedValueOnce(1),
      } as unknown as RedisService;
      expect(await releaseBotReservations(redisBroken, ["b1"], "r1")).toBe(1);
      expect(brokenClient.defineCommand).toHaveBeenCalledTimes(1);
      expect(redisBroken.eval).toHaveBeenCalledTimes(1);
    });
  });
});

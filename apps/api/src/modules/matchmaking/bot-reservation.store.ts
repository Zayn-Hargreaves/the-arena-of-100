// ============================================================
// Bot Reservation Store - Atomic Redis Leases for Match Bots
// ============================================================

import type { Logger } from "@nestjs/common";
import type { RedisService } from "../redis/redis.service";

export const BOT_RESERVATION_PREFIX = "bot:reservation:";
export const ROOM_BOT_RESERVATIONS_PREFIX = "bot:room-reservations:";
export const BOT_RESERVATION_TTL_SEC = 3600; // 1 hour safety TTL

export function botReservationKey(botId: string): string {
  return `${BOT_RESERVATION_PREFIX}${botId}`;
}

export function roomBotReservationsKey(reservationId: string): string {
  return `${ROOM_BOT_RESERVATIONS_PREFIX}${reservationId}`;
}

const RESERVE_AVAILABLE_BOTS_LUA = `
local roomKey = KEYS[1]
local reservationId = ARGV[1]
local ttlSec = tonumber(ARGV[2])
local needed = tonumber(ARGV[3])
local reserved = {}
local count = 0

for i = 2, #KEYS do
  if count >= needed then
    break
  end
  local botId = ARGV[i + 2]
  if redis.call('SET', KEYS[i], reservationId, 'NX', 'EX', ttlSec) then
    redis.call('SADD', roomKey, botId)
    table.insert(reserved, botId)
    count = count + 1
  end
end

if count > 0 then
  redis.call('EXPIRE', roomKey, ttlSec)
end
return reserved
`;

const RELEASE_BOT_RESERVATIONS_LUA = `
local roomKey = KEYS[1]
local reservationId = ARGV[1]
local released = 0

for i = 2, #KEYS do
  if redis.call('GET', KEYS[i]) == reservationId then
    redis.call('DEL', KEYS[i])
    released = released + 1
  end
  redis.call('SREM', roomKey, ARGV[i])
end

return released
`;

/**
 * Atomically reserves up to `needed` unreserved bots from `candidateBotIds`
 * under `reservationId`. Bots already reserved by another active match are
 * skipped without disturbing their existing lease.
 */
export async function reserveAvailableBots(
  redis: RedisService,
  candidateBotIds: string[],
  reservationId: string,
  needed: number,
  ttlSec = BOT_RESERVATION_TTL_SEC,
): Promise<string[]> {
  if (candidateBotIds.length === 0 || needed <= 0) {
    return [];
  }

  const keys = [
    roomBotReservationsKey(reservationId),
    ...candidateBotIds.map(botReservationKey),
  ];
  const args = [
    reservationId,
    String(ttlSec),
    String(needed),
    ...candidateBotIds,
  ];

  const result = await redis.eval(RESERVE_AVAILABLE_BOTS_LUA, keys, args);
  if (!Array.isArray(result)) {
    return [];
  }
  return result.filter((id): id is string => typeof id === "string");
}

/**
 * CAS-releases reservations for specific `botIds` only when still owned by
 * `reservationId`, and removes them from the room's reservation index set.
 */
export async function releaseBotReservations(
  redis: RedisService,
  botIds: string[],
  reservationId: string,
): Promise<number> {
  if (botIds.length === 0 || typeof redis.eval !== "function") {
    return 0;
  }

  const keys = [
    roomBotReservationsKey(reservationId),
    ...botIds.map(botReservationKey),
  ];
  const args = [reservationId, ...botIds];
  const released = await redis.eval(RELEASE_BOT_RESERVATIONS_LUA, keys, args);
  return typeof released === "number" ? released : 0;
}

/**
 * Releases all bot reservations currently indexed for `roomId`.
 * Short-circuits with zero Lua calls when no bots were reserved for the room.
 */
export async function releaseRoomBotReservations(
  redis: RedisService,
  roomId: string,
): Promise<number> {
  if (
    typeof redis.smembers !== "function" ||
    typeof redis.eval !== "function"
  ) {
    return 0;
  }

  const botIds = await redis.smembers(roomBotReservationsKey(roomId));
  if (!Array.isArray(botIds) || botIds.length === 0) {
    return 0;
  }

  return releaseBotReservations(redis, botIds, roomId);
}

/**
 * Best-effort wrapper around `releaseBotReservations` for rollback/failure paths.
 */
export async function releaseBotReservationsBestEffort(
  redis: RedisService,
  botIds: string[],
  reservationId: string,
  logger: Logger,
): Promise<void> {
  if (botIds.length === 0) return;
  try {
    await releaseBotReservations(redis, botIds, reservationId);
  } catch (err) {
    logger.warn(
      `Failed to release ${botIds.length} bot reservation(s) for ${reservationId}`,
      err,
    );
  }
}

/**
 * Best-effort wrapper around `releaseRoomBotReservations` for match finish,
 * room disband, and rollback paths where Redis failure must not block cleanup.
 */
export async function releaseRoomBotReservationsBestEffort(
  redis: RedisService,
  roomId: string,
  logger: Logger,
): Promise<void> {
  try {
    await releaseRoomBotReservations(redis, roomId);
  } catch (err) {
    logger.warn(`Failed to release bot reservations for room ${roomId}`, err);
  }
}

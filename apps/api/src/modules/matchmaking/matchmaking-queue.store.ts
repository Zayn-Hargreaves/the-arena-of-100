// ============================================================
// Matchmaking Queue Store - Redis Store for Matchmaking Tickets
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { ErrorCode, RoomError } from "@arena/shared";
import { RedisService } from "../redis/redis.service";

export interface MatchmakingTicket {
  userId: string;
  username: string;
  elo: number;
  socketId: string;
  category?: string;
  joinedAt: number; // Unix timestamp in ms
  ticketId?: string;
  joinSeq?: number;
}

export const MATCHMAKING_QUEUE_ZSET = "matchmaking:queue:zset";
export const MATCHMAKING_TICKET_PREFIX = "matchmaking:ticket:";
export const MATCHMAKING_TICKET_SEQ_PREFIX = "matchmaking:ticket-seq:";
export const MATCHMAKING_TICKET_TTL_SEC = 300; // 5 minutes
export const MATCHMAKING_RESET_LOCK_KEY = "matchmaking:reset:in-progress";
export const MATCHMAKING_RESET_LOCK_TTL_SEC = 60;
export const MATCHMAKING_WORKER_BATCHES_ZSET = "matchmaking:worker:batches";
export const MATCHMAKING_WORKER_BATCH_TTL_MS = 60_000;
export const MATCHMAKING_QUEUE_PAGE_SIZE = 200;
export const MATCHMAKING_RESET_PAUSED_MESSAGE =
  "System reset in progress; matchmaking is temporarily paused";

export function isMatchmakingResetError(error: unknown): boolean {
  return (
    error instanceof RoomError &&
    error.code === ErrorCode.INTERNAL_ERROR &&
    error.message === MATCHMAKING_RESET_PAUSED_MESSAGE
  );
}

export function matchmakingTicketSeqKey(userId: string): string {
  return `${MATCHMAKING_TICKET_SEQ_PREFIX}${userId}`;
}

const NEXT_JOIN_SEQ_COMMAND = "mmNextJoinSeq";
const ADD_TICKET_IF_LATEST_COMMAND = "mmAddTicketIfLatest";
const TRY_ENTER_WORKER_BATCH_COMMAND = "mmTryEnterWorkerBatch";
const RENEW_WORKER_BATCH_COMMAND = "mmRenewWorkerBatch";
const HAS_ACTIVE_WORKER_BATCHES_COMMAND = "mmHasActiveWorkerBatches";
const ADD_TICKET_COMMAND = "mmAddTicket";
const REMOVE_TICKET_IF_SOCKET_COMMAND = "mmRemoveTicketIfSocket";
const ATOMIC_POP_TICKETS_COMMAND = "mmAtomicPopTickets";
const PRUNE_STALE_TICKET_COMMAND = "mmPruneStaleTicket";

const PRUNE_STALE_TICKET_LUA = `
  local current = redis.call('GET', KEYS[2])
  if ARGV[2] == 'missing' then
    if not current then
      return redis.call('ZREM', KEYS[1], ARGV[1])
    end
    return 0
  end
  if current == ARGV[3] then
    return redis.call('ZREM', KEYS[1], ARGV[1])
  end
  return 0
`;

const REMOVE_TICKET_IF_SOCKET_LUA = `
  local raw = redis.call('GET', KEYS[1])
  if not raw then
    return 0
  end
  local ok, ticket = pcall(cjson.decode, raw)
  if not ok or type(ticket) ~= 'table' or ticket.socketId ~= ARGV[2] then
    return 0
  end
  redis.call('DEL', KEYS[1])
  return redis.call('ZREM', KEYS[2], ARGV[1])
`;

const ATOMIC_POP_TICKETS_LUA = `
  local zsetKey = KEYS[1]
  local n = #KEYS - 1
  local hasExpected = (#ARGV == n * 2)
  local popped = {}
  local allValid = true
  local missingIndices = {}

  local function normOpt(v)
    if v == nil or v == cjson.null then
      return nil
    end
    return v
  end

  local function ticketsMatch(actualRaw, expectedRaw)
    local okA, actual = pcall(cjson.decode, actualRaw)
    local okE, expected = pcall(cjson.decode, expectedRaw)
    if not okA or not okE or type(actual) ~= 'table' or type(expected) ~= 'table' then
      return false
    end
    if normOpt(actual.ticketId) ~= normOpt(expected.ticketId) then
      return false
    end
    if normOpt(actual.joinSeq) ~= normOpt(expected.joinSeq) then
      return false
    end
    if actual.userId ~= expected.userId
      or actual.elo ~= expected.elo
      or actual.socketId ~= expected.socketId
      or actual.joinedAt ~= expected.joinedAt
      or normOpt(actual.category) ~= normOpt(expected.category) then
      return false
    end
    return true
  end

  for i = 1, n do
    local ticketKey = KEYS[i + 1]
    local val = redis.call('GET', ticketKey)
    if not val then
      allValid = false
      table.insert(missingIndices, i)
    elseif hasExpected and not ticketsMatch(val, ARGV[n + i]) then
      allValid = false
    else
      table.insert(popped, val)
    end
  end

  if not allValid then
    for _, idx in ipairs(missingIndices) do
      redis.call('ZREM', zsetKey, ARGV[idx])
    end
    return {}
  end

  -- Remove from zset and delete keys
  for i = 1, n do
    local ticketKey = KEYS[i + 1]
    redis.call('ZREM', zsetKey, ARGV[i])
    redis.call('DEL', ticketKey)
  end

  return popped
`;

const TRY_ENTER_WORKER_BATCH_SCRIPT = `
  if redis.call('EXISTS', KEYS[1]) == 1 then
    return 0
  end
  local t = redis.call('TIME')
  local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  local ttlMs = tonumber(ARGV[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', nowMs)
  redis.call('ZADD', KEYS[2], nowMs + ttlMs, ARGV[2])
  redis.call('PEXPIRE', KEYS[2], ttlMs)
  return 1
`;

const RENEW_WORKER_BATCH_SCRIPT = `
  local t = redis.call('TIME')
  local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  local ttlMs = tonumber(ARGV[1])
  local score = redis.call('ZSCORE', KEYS[1], ARGV[2])
  if not score or tonumber(score) <= nowMs then
    return 0
  end
  redis.call('ZADD', KEYS[1], nowMs + ttlMs, ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ttlMs)
  return 1
`;

const HAS_ACTIVE_WORKER_BATCHES_SCRIPT = `
  local t = redis.call('TIME')
  local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', nowMs)
  return redis.call('ZCARD', KEYS[1]) > 0 and 1 or 0
`;

const ADD_TICKET_SCRIPT = `
  if redis.call('EXISTS', KEYS[1]) == 1 then
    return 0
  end
  local zsetType = redis.call('TYPE', KEYS[3]).ok
  if zsetType ~= 'none' and zsetType ~= 'zset' then
    return redis.error_reply('WRONGTYPE Operation against a key holding the wrong kind of value')
  end
  local score = tonumber(ARGV[3])
  if not score then
    return redis.error_reply('ERR value is not a valid float')
  end
  redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
  redis.call('ZADD', KEYS[3], score, ARGV[4])
  return 1
`;

const NEXT_JOIN_SEQ_SCRIPT = `
  local ttl = tonumber(ARGV[1])
  local currentSeq = tonumber(redis.call('GET', KEYS[1]) or '0')
  local existingSeq = 0
  local existingRaw = redis.call('GET', KEYS[2])
  if existingRaw then
    local ok, existing = pcall(cjson.decode, existingRaw)
    if ok and type(existing) == 'table' then
      existingSeq = tonumber(existing.joinSeq) or 0
    end
  end
  local nextSeq = math.max(currentSeq, existingSeq) + 1
  redis.call('SET', KEYS[1], tostring(nextSeq), 'EX', ttl)
  return nextSeq
`;

const ADD_TICKET_IF_LATEST_SCRIPT = `
  if redis.call('EXISTS', KEYS[4]) == 1 then
    return -1
  end
  local nextSeq = tonumber(ARGV[3])
  local currentSeq = tonumber(redis.call('GET', KEYS[3]) or '0')
  if nextSeq and nextSeq < currentSeq then
    return 0
  end
  local existingRaw = redis.call('GET', KEYS[1])
  local existingSeq = nil
  if existingRaw then
    local ok, existing = pcall(cjson.decode, existingRaw)
    if ok and type(existing) == 'table' then
      existingSeq = tonumber(existing.joinSeq)
      if existingSeq and nextSeq and nextSeq < existingSeq then
        return 0
      end
    end
  end
  local ttl = tonumber(ARGV[4])
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ttl)
  redis.call('ZADD', KEYS[2], tonumber(ARGV[2]), ARGV[5])
  if nextSeq or existingSeq then
    local targetSeq = math.max(currentSeq, existingSeq or 0, nextSeq or 0)
    redis.call('SET', KEYS[3], tostring(targetSeq), 'EX', ttl)
  end
  return 1
`;

type DefineCommandClient = {
  defineCommand?: (
    name: string,
    def: { lua: string; numberOfKeys?: number },
  ) => void;
};

type LuaCapableClient = Record<string, unknown> & DefineCommandClient;

const registeredNextJoinSeqClients = new WeakSet<object>();
const registeredAddTicketIfLatestClients = new WeakSet<object>();
const registeredTryEnterWorkerBatchClients = new WeakSet<object>();
const registeredRenewWorkerBatchClients = new WeakSet<object>();
const registeredHasActiveWorkerBatchesClients = new WeakSet<object>();
const registeredAddTicketClients = new WeakSet<object>();
const registeredRemoveClients = new WeakSet<object>();
const registeredPopClients = new WeakSet<object>();
const registeredPruneClients = new WeakSet<object>();

function assertBinaryLuaReply(operation: string, result: unknown): boolean {
  if (result !== 0 && result !== 1) {
    throw new Error(`Unexpected ${operation} Lua reply: ${String(result)}`);
  }
  return result === 1;
}

function ensureCommandRegistered(
  client: DefineCommandClient,
  registry: WeakSet<object>,
  name: string,
  lua: string,
  numberOfKeys?: number,
): boolean {
  const dynamicClient = client as LuaCapableClient;
  if (registry.has(client as object)) {
    return typeof dynamicClient[name] === "function";
  }
  if (typeof client.defineCommand !== "function") {
    return false;
  }
  client.defineCommand(
    name,
    numberOfKeys === undefined ? { lua } : { lua, numberOfKeys },
  );
  if (typeof dynamicClient[name] !== "function") {
    return false;
  }
  registry.add(client as object);
  return true;
}

function ensureLuaCommand(
  client: object,
  registry: WeakSet<object>,
  name: string,
  lua: string,
  numberOfKeys?: number,
): boolean {
  return ensureCommandRegistered(
    client as DefineCommandClient,
    registry,
    name,
    lua,
    numberOfKeys,
  );
}

@Injectable()
export class MatchmakingQueueStore {
  private readonly logger = new Logger(MatchmakingQueueStore.name);

  constructor(private readonly redis: RedisService) {}

  async isResetInProgress(): Promise<boolean> {
    return this.redis.exists(MATCHMAKING_RESET_LOCK_KEY);
  }

  async acquireResetLock(
    token: string,
    ttlSec = MATCHMAKING_RESET_LOCK_TTL_SEC,
  ): Promise<boolean> {
    return this.redis.acquireLease(MATCHMAKING_RESET_LOCK_KEY, token, ttlSec);
  }

  async releaseResetLock(token: string): Promise<boolean> {
    return this.redis.releaseLease(MATCHMAKING_RESET_LOCK_KEY, token);
  }

  async renewResetLock(
    token: string,
    ttlSec = MATCHMAKING_RESET_LOCK_TTL_SEC,
  ): Promise<boolean> {
    return this.redis.renewLease(MATCHMAKING_RESET_LOCK_KEY, token, ttlSec);
  }

  async tryEnterWorkerBatch(
    batchId: string,
    ttlMs = MATCHMAKING_WORKER_BATCH_TTL_MS,
  ): Promise<boolean> {
    const client = this.redis.getClient();
    const useCommand = ensureCommandRegistered(
      client,
      registeredTryEnterWorkerBatchClients,
      TRY_ENTER_WORKER_BATCH_COMMAND,
      TRY_ENTER_WORKER_BATCH_SCRIPT,
      2,
    );
    const result = useCommand
      ? await (
          client as unknown as {
            mmTryEnterWorkerBatch: (...args: string[]) => Promise<unknown>;
          }
        ).mmTryEnterWorkerBatch(
          MATCHMAKING_RESET_LOCK_KEY,
          MATCHMAKING_WORKER_BATCHES_ZSET,
          String(ttlMs),
          batchId,
        )
      : await client.eval(
          TRY_ENTER_WORKER_BATCH_SCRIPT,
          2,
          MATCHMAKING_RESET_LOCK_KEY,
          MATCHMAKING_WORKER_BATCHES_ZSET,
          String(ttlMs),
          batchId,
        );
    return assertBinaryLuaReply("tryEnterWorkerBatch", result);
  }

  async renewWorkerBatch(
    batchId: string,
    ttlMs = MATCHMAKING_WORKER_BATCH_TTL_MS,
  ): Promise<boolean> {
    const client = this.redis.getClient();
    const useCommand = ensureCommandRegistered(
      client,
      registeredRenewWorkerBatchClients,
      RENEW_WORKER_BATCH_COMMAND,
      RENEW_WORKER_BATCH_SCRIPT,
      1,
    );
    const result = useCommand
      ? await (
          client as unknown as {
            mmRenewWorkerBatch: (...args: string[]) => Promise<unknown>;
          }
        ).mmRenewWorkerBatch(
          MATCHMAKING_WORKER_BATCHES_ZSET,
          String(ttlMs),
          batchId,
        )
      : await client.eval(
          RENEW_WORKER_BATCH_SCRIPT,
          1,
          MATCHMAKING_WORKER_BATCHES_ZSET,
          String(ttlMs),
          batchId,
        );
    return assertBinaryLuaReply("renewWorkerBatch", result);
  }

  async leaveWorkerBatch(batchId: string): Promise<void> {
    const client = this.redis.getClient();
    await client.zrem(MATCHMAKING_WORKER_BATCHES_ZSET, batchId);
  }

  async hasActiveWorkerBatches(): Promise<boolean> {
    const client = this.redis.getClient();
    const useCommand = ensureCommandRegistered(
      client,
      registeredHasActiveWorkerBatchesClients,
      HAS_ACTIVE_WORKER_BATCHES_COMMAND,
      HAS_ACTIVE_WORKER_BATCHES_SCRIPT,
      1,
    );
    const result = useCommand
      ? await (
          client as unknown as {
            mmHasActiveWorkerBatches: (...args: string[]) => Promise<unknown>;
          }
        ).mmHasActiveWorkerBatches(MATCHMAKING_WORKER_BATCHES_ZSET)
      : await client.eval(
          HAS_ACTIVE_WORKER_BATCHES_SCRIPT,
          1,
          MATCHMAKING_WORKER_BATCHES_ZSET,
        );
    return assertBinaryLuaReply("hasActiveWorkerBatches", result);
  }

  /**
   * Add or update a player's matchmaking ticket in Redis atomically.
   * Checks the shared system-reset lock before writing so a ticket and its
   * sorted-set entry can never be written during reset or left behind by a
   * failed post-write check.
   */
  async addTicket(ticket: MatchmakingTicket): Promise<void> {
    const client = this.redis.getClient();
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${ticket.userId}`;
    const payload = JSON.stringify(ticket);
    const useCommand = ensureCommandRegistered(
      client,
      registeredAddTicketClients,
      ADD_TICKET_COMMAND,
      ADD_TICKET_SCRIPT,
      3,
    );

    const result = useCommand
      ? await (
          client as unknown as {
            mmAddTicket: (...args: string[]) => Promise<unknown>;
          }
        ).mmAddTicket(
          MATCHMAKING_RESET_LOCK_KEY,
          ticketKey,
          MATCHMAKING_QUEUE_ZSET,
          payload,
          String(MATCHMAKING_TICKET_TTL_SEC),
          String(ticket.elo),
          ticket.userId,
        )
      : await client.eval(
          ADD_TICKET_SCRIPT,
          3,
          MATCHMAKING_RESET_LOCK_KEY,
          ticketKey,
          MATCHMAKING_QUEUE_ZSET,
          payload,
          String(MATCHMAKING_TICKET_TTL_SEC),
          String(ticket.elo),
          ticket.userId,
        );

    const added = assertBinaryLuaReply("addTicket", result);
    if (!added) {
      throw new RoomError(
        ErrorCode.INTERNAL_ERROR,
        MATCHMAKING_RESET_PAUSED_MESSAGE,
      );
    }
  }

  /**
   * Allocate a monotonic per-user join sequence number in Redis.
   * Reads the live ticket's joinSeq as a floor so a new join can never receive
   * a sequence lower than an existing live ticket even if the sequence key expired.
   */
  async nextJoinSeq(userId: string): Promise<number> {
    const client = this.redis.getClient();
    const seqKey = matchmakingTicketSeqKey(userId);
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${userId}`;
    const useCommand = ensureCommandRegistered(
      client,
      registeredNextJoinSeqClients,
      NEXT_JOIN_SEQ_COMMAND,
      NEXT_JOIN_SEQ_SCRIPT,
      2,
    );
    const result = useCommand
      ? await (
          client as unknown as {
            mmNextJoinSeq: (...args: string[]) => Promise<unknown>;
          }
        ).mmNextJoinSeq(seqKey, ticketKey, String(MATCHMAKING_TICKET_TTL_SEC))
      : await client.eval(
          NEXT_JOIN_SEQ_SCRIPT,
          2,
          seqKey,
          ticketKey,
          MATCHMAKING_TICKET_TTL_SEC,
        );
    if (
      typeof result !== "number" ||
      !Number.isSafeInteger(result) ||
      result <= 0
    ) {
      throw new Error(`Unexpected nextJoinSeq Lua reply: ${String(result)}`);
    }
    return result;
  }

  /**
   * Atomically add or update a player's ticket only if no newer joinSeq exists.
   * Refreshes the sequence key value/TTL alongside the ticket write so the
   * sequence key lives at least as long as the ticket.
   * Returns true when the ticket was written, false when a newer ticket won.
   */
  async addTicketIfLatest(ticket: MatchmakingTicket): Promise<boolean> {
    const client = this.redis.getClient();
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${ticket.userId}`;
    const seqKey = matchmakingTicketSeqKey(ticket.userId);
    const payload = JSON.stringify(ticket);
    const incomingSeq =
      typeof ticket.joinSeq === "number" ? String(ticket.joinSeq) : "";
    const useCommand = ensureCommandRegistered(
      client,
      registeredAddTicketIfLatestClients,
      ADD_TICKET_IF_LATEST_COMMAND,
      ADD_TICKET_IF_LATEST_SCRIPT,
      4,
    );

    const result = useCommand
      ? await (
          client as unknown as {
            mmAddTicketIfLatest: (...args: string[]) => Promise<unknown>;
          }
        ).mmAddTicketIfLatest(
          ticketKey,
          MATCHMAKING_QUEUE_ZSET,
          seqKey,
          MATCHMAKING_RESET_LOCK_KEY,
          payload,
          String(ticket.elo),
          incomingSeq,
          String(MATCHMAKING_TICKET_TTL_SEC),
          ticket.userId,
        )
      : await client.eval(
          ADD_TICKET_IF_LATEST_SCRIPT,
          4,
          ticketKey,
          MATCHMAKING_QUEUE_ZSET,
          seqKey,
          MATCHMAKING_RESET_LOCK_KEY,
          payload,
          ticket.elo,
          incomingSeq,
          MATCHMAKING_TICKET_TTL_SEC,
          ticket.userId,
        );
    if (result === -1) {
      throw new RoomError(
        ErrorCode.INTERNAL_ERROR,
        MATCHMAKING_RESET_PAUSED_MESSAGE,
      );
    }
    if (result !== 0 && result !== 1) {
      throw new Error(
        `Unexpected addTicketIfLatest Lua reply: ${String(result)}`,
      );
    }
    return result === 1;
  }

  /**
   * Remove a player's ticket from the queue.
   * If socketId is provided, only removes if the stored ticket belongs to that socket.
   */
  async removeTicket(userId: string, socketId?: string): Promise<boolean> {
    const client = this.redis.getClient();
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${userId}`;

    if (socketId) {
      try {
        const result = ensureLuaCommand(
          client as object,
          registeredRemoveClients,
          REMOVE_TICKET_IF_SOCKET_COMMAND,
          REMOVE_TICKET_IF_SOCKET_LUA,
          2,
        )
          ? await (
              (client as unknown as LuaCapableClient)[
                REMOVE_TICKET_IF_SOCKET_COMMAND
              ] as (...args: string[]) => Promise<unknown>
            )(ticketKey, MATCHMAKING_QUEUE_ZSET, userId, socketId)
          : await client.eval(
              REMOVE_TICKET_IF_SOCKET_LUA,
              2,
              ticketKey,
              MATCHMAKING_QUEUE_ZSET,
              userId,
              socketId,
            );
        return Number(result) > 0;
      } catch (err) {
        this.logger.error("Failed to execute removeTicket Lua script", err);
        return false;
      }
    }

    const pipeline = client.pipeline();
    pipeline.del(ticketKey);
    pipeline.zrem(MATCHMAKING_QUEUE_ZSET, userId);
    const results = await pipeline.exec();

    // Check if the key was in the sorted set
    const zremResult = results?.[1]?.[1];
    return Number(zremResult) > 0;
  }

  /**
   * Retrieve a player's ticket if it exists.
   */
  async getTicket(userId: string): Promise<MatchmakingTicket | null> {
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${userId}`;
    return this.redis.getJSON<MatchmakingTicket>(ticketKey);
  }

  /**
   * Get total number of players waiting in the queue.
   */
  async getQueueCount(): Promise<number> {
    const client = this.redis.getClient();
    return client.zcard(MATCHMAKING_QUEUE_ZSET);
  }

  /**
   * Get all active tickets in the queue sorted by ELO.
   * Captures the sorted-set ID list once so concurrent joins/leaves cannot
   * shift offsets mid-traversal, deduplicates userIds, batches MGET calls,
   * and prunes expired/corrupt entries after traversal.
   */
  async getAllTickets(
    pageSize = MATCHMAKING_QUEUE_PAGE_SIZE,
  ): Promise<MatchmakingTicket[]> {
    const client = this.redis.getClient();
    const effectivePageSize = Math.max(1, Math.floor(pageSize));
    const rawUserIds = await client.zrange(MATCHMAKING_QUEUE_ZSET, 0, -1);
    if (!rawUserIds || rawUserIds.length === 0) {
      return [];
    }

    const userIds = Array.from(new Set(rawUserIds));
    const activeTickets: MatchmakingTicket[] = [];
    const staleEntries: Array<
      | { userId: string; kind: "missing" }
      | { userId: string; kind: "raw"; raw: string }
    > = [];

    for (let offset = 0; offset < userIds.length; offset += effectivePageSize) {
      const pageIds = userIds.slice(offset, offset + effectivePageSize);
      const ticketKeys = pageIds.map(
        (id) => `${MATCHMAKING_TICKET_PREFIX}${id}`,
      );
      const payloads = await client.mget(...ticketKeys);

      for (let i = 0; i < pageIds.length; i++) {
        const raw = payloads[i];
        const userId = pageIds[i];
        if (raw === null || raw === undefined) {
          staleEntries.push({ userId, kind: "missing" });
        } else {
          try {
            activeTickets.push(JSON.parse(raw) as MatchmakingTicket);
          } catch {
            staleEntries.push({ userId, kind: "raw", raw });
          }
        }
      }
    }

    if (staleEntries.length > 0) {
      const prunedCount = await this.pruneStaleTickets(
        client,
        staleEntries,
        effectivePageSize,
      );
      this.logger.debug(
        `Pruned ${prunedCount}/${staleEntries.length} stale tickets from matchmaking queue`,
      );
    }

    return activeTickets;
  }

  private async pruneStaleTickets(
    client: ReturnType<RedisService["getClient"]>,
    staleEntries: Array<
      | { userId: string; kind: "missing" }
      | { userId: string; kind: "raw"; raw: string }
    >,
    batchSize: number,
    offset = 0,
    prunedTotal = 0,
  ): Promise<number> {
    if (offset >= staleEntries.length) return prunedTotal;
    const batch = staleEntries.slice(offset, offset + batchSize);
    const hasLua = ensureLuaCommand(
      client as object,
      registeredPruneClients,
      PRUNE_STALE_TICKET_COMMAND,
      PRUNE_STALE_TICKET_LUA,
    );
    const results = await Promise.all(
      batch.map(async (entry) => {
        const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${entry.userId}`;
        const keys = [MATCHMAKING_QUEUE_ZSET, ticketKey];
        const args =
          entry.kind === "missing"
            ? [entry.userId, "missing", ""]
            : [entry.userId, "raw", entry.raw];
        const reply = hasLua
          ? await (
              (client as unknown as LuaCapableClient)[
                PRUNE_STALE_TICKET_COMMAND
              ] as (...params: Array<string | number>) => Promise<unknown>
            )(keys.length, ...keys, ...args)
          : await client.eval(
              PRUNE_STALE_TICKET_LUA,
              keys.length,
              ...keys,
              ...args,
            );
        return assertBinaryLuaReply(PRUNE_STALE_TICKET_COMMAND, reply) ? 1 : 0;
      }),
    );
    const batchPruned = results.reduce<number>((sum, n) => sum + n, 0);
    return this.pruneStaleTickets(
      client,
      staleEntries,
      batchSize,
      offset + batch.length,
      prunedTotal + batchPruned,
    );
  }

  /**
   * Atomically pop a group of matched tickets from the queue.
   * Ensures that no concurrent worker or race condition can pop the same tickets twice
   * or consume a newer replacement ticket for a re-queued user.
   */
  async atomicPopTickets(
    userIds: string[],
    expectedTickets?: MatchmakingTicket[],
  ): Promise<MatchmakingTicket[]> {
    if (userIds.length === 0) return [];
    if (expectedTickets && expectedTickets.length !== userIds.length) {
      return [];
    }

    const client = this.redis.getClient();
    const ticketKeys = userIds.map((id) => `${MATCHMAKING_TICKET_PREFIX}${id}`);
    const keys = [MATCHMAKING_QUEUE_ZSET, ...ticketKeys];
    const args = expectedTickets
      ? [...userIds, ...expectedTickets.map((t) => JSON.stringify(t))]
      : userIds;

    try {
      const results = (
        ensureLuaCommand(
          client as object,
          registeredPopClients,
          ATOMIC_POP_TICKETS_COMMAND,
          ATOMIC_POP_TICKETS_LUA,
        )
          ? await (
              (client as unknown as LuaCapableClient)[
                ATOMIC_POP_TICKETS_COMMAND
              ] as (...args: Array<string | number>) => Promise<unknown>
            )(keys.length, ...keys, ...args)
          : await client.eval(
              ATOMIC_POP_TICKETS_LUA,
              keys.length,
              ...keys,
              ...args,
            )
      ) as string[];

      if (!results || !Array.isArray(results)) {
        return [];
      }

      const tickets: MatchmakingTicket[] = [];
      for (const r of results) {
        try {
          tickets.push(JSON.parse(r) as MatchmakingTicket);
        } catch {
          // Skip malformed JSON entry
        }
      }
      return tickets;
    } catch (err) {
      this.logger.error("Failed to execute atomicPopTickets Lua script", err);
      return [];
    }
  }
}

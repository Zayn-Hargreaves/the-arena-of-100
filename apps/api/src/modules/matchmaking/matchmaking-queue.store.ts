// ============================================================
// Matchmaking Queue Store - Redis Store for Matchmaking Tickets
// ============================================================

import { Injectable, Logger } from "@nestjs/common";
import { RedisService } from "../redis/redis.service";

export interface MatchmakingTicket {
  userId: string;
  username: string;
  elo: number;
  socketId: string;
  category?: string;
  joinedAt: number; // Unix timestamp in ms
  ticketId?: string;
}

export const MATCHMAKING_QUEUE_ZSET = "matchmaking:queue:zset";
export const MATCHMAKING_TICKET_PREFIX = "matchmaking:ticket:";
export const MATCHMAKING_TICKET_TTL_SEC = 300; // 5 minutes
export const MATCHMAKING_QUEUE_PAGE_SIZE = 200;

const REMOVE_TICKET_IF_SOCKET_COMMAND = "mmRemoveTicketIfSocket";
const REMOVE_TICKET_IF_SOCKET_LUA = `
  local raw = redis.call('GET', KEYS[1])
  if not raw then
    return 0
  end
  local ticket = cjson.decode(raw)
  if ticket.socketId ~= ARGV[2] then
    return 0
  end
  redis.call('DEL', KEYS[1])
  return redis.call('ZREM', KEYS[2], ARGV[1])
`;

const ATOMIC_POP_TICKETS_COMMAND = "mmAtomicPopTickets";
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

type LuaCapableClient = {
  defineCommand?: (
    name: string,
    def: { lua: string; numberOfKeys?: number },
  ) => void;
  [key: string]: unknown;
};

const registeredRemoveClients = new WeakSet<object>();
const registeredPopClients = new WeakSet<object>();

function ensureLuaCommand(
  client: object,
  registry: WeakSet<object>,
  name: string,
  lua: string,
  numberOfKeys?: number,
): boolean {
  if (registry.has(client)) return true;
  const candidate = client as LuaCapableClient;
  if (typeof candidate.defineCommand !== "function") {
    return false;
  }
  candidate.defineCommand(
    name,
    numberOfKeys === undefined ? { lua } : { lua, numberOfKeys },
  );
  if (typeof candidate[name] !== "function") {
    return false;
  }
  registry.add(client);
  return true;
}

@Injectable()
export class MatchmakingQueueStore {
  private readonly logger = new Logger(MatchmakingQueueStore.name);

  constructor(private readonly redis: RedisService) {}

  /**
   * Add or update a player's matchmaking ticket in Redis.
   */
  async addTicket(ticket: MatchmakingTicket): Promise<void> {
    const client = this.redis.getClient();
    const ticketKey = `${MATCHMAKING_TICKET_PREFIX}${ticket.userId}`;
    const payload = JSON.stringify(ticket);

    const pipeline = client.pipeline();
    pipeline.set(ticketKey, payload, "EX", MATCHMAKING_TICKET_TTL_SEC);
    pipeline.zadd(MATCHMAKING_QUEUE_ZSET, ticket.elo, ticket.userId);
    const results = await pipeline.exec();
    if (results) {
      const [setResult, zaddResult] = results;
      const setErr = setResult?.[0];
      const zaddErr = zaddResult?.[0];

      if (setErr || zaddErr) {
        const cleanupPipeline = client.pipeline();
        if (!setErr) {
          cleanupPipeline.del(ticketKey);
        }
        if (!zaddErr) {
          cleanupPipeline.zrem(MATCHMAKING_QUEUE_ZSET, ticket.userId);
        }
        try {
          await cleanupPipeline.exec();
        } catch (cleanupErr) {
          this.logger.warn(
            `Failed compensating cleanup in addTicket for user ${ticket.userId}`,
            cleanupErr,
          );
        }
        throw setErr ?? zaddErr;
      }
    }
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
   * Get all active tickets in the queue sorted by ELO using bounded pages.
   * Auto-prunes stale entries whose ticket JSON expired after scanning all
   * pages so offsets never shift mid-traversal.
   */
  async getAllTickets(
    pageSize = MATCHMAKING_QUEUE_PAGE_SIZE,
  ): Promise<MatchmakingTicket[]> {
    const client = this.redis.getClient();
    const effectivePageSize = Math.max(1, Math.floor(pageSize));
    const activeTickets: MatchmakingTicket[] = [];
    const staleUserIds: string[] = [];

    await this.readTicketPage(
      client,
      0,
      effectivePageSize,
      activeTickets,
      staleUserIds,
    );

    if (staleUserIds.length > 0) {
      await this.pruneStaleTickets(client, staleUserIds, effectivePageSize);
      this.logger.debug(
        `Pruned ${staleUserIds.length} stale tickets from matchmaking queue`,
      );
    }

    return activeTickets;
  }

  private async readTicketPage(
    client: ReturnType<RedisService["getClient"]>,
    offset: number,
    pageSize: number,
    activeTickets: MatchmakingTicket[],
    staleUserIds: string[],
  ): Promise<void> {
    const userIds = await client.zrange(
      MATCHMAKING_QUEUE_ZSET,
      offset,
      offset + pageSize - 1,
    );
    if (!userIds || userIds.length === 0) {
      return;
    }

    const ticketKeys = userIds.map((id) => `${MATCHMAKING_TICKET_PREFIX}${id}`);
    const payloads = await client.mget(...ticketKeys);

    for (let i = 0; i < userIds.length; i++) {
      const raw = payloads[i];
      const userId = userIds[i];
      if (!raw) {
        staleUserIds.push(userId);
      } else {
        try {
          activeTickets.push(JSON.parse(raw) as MatchmakingTicket);
        } catch {
          staleUserIds.push(userId);
        }
      }
    }

    if (userIds.length < pageSize) {
      return;
    }

    await this.readTicketPage(
      client,
      offset + userIds.length,
      pageSize,
      activeTickets,
      staleUserIds,
    );
  }

  private async pruneStaleTickets(
    client: ReturnType<RedisService["getClient"]>,
    staleUserIds: string[],
    batchSize: number,
    offset = 0,
  ): Promise<void> {
    if (offset >= staleUserIds.length) return;
    const batch = staleUserIds.slice(offset, offset + batchSize);
    await client.zrem(MATCHMAKING_QUEUE_ZSET, ...batch);
    await this.pruneStaleTickets(
      client,
      staleUserIds,
      batchSize,
      offset + batch.length,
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

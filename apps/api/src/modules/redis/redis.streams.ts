// ============================================================
// Redis Streams — typed wrappers + blocking reader pool
// ============================================================
// Pure functions over the ioredis stream commands. Service-layer code MUST
// go through these — never getClient() — so call sites can't reach untyped
// raw replies. Each entry carries a single "data" field holding the JSON
// CommandEnvelope. The stream is capped with MAXLEN ~ so it can't grow
// unbounded (also trimmed/deleted with the match on finish).

import { Logger } from "@nestjs/common";
import Redis from "ioredis";
import type { RedisService } from "./redis.service";

const STREAM_MAXLEN = 10_000;
const STREAM_FIELD = "data";

export interface StreamEntry {
  readonly id: string;
  readonly data: string;
}

export const BLOCKING_READER_POOL_MAX = 16;

interface BlockingReaderWaiter {
  resolve: (reader: Redis | null) => void;
  onAbort?: () => void;
}

export interface BlockingReaderPoolRefs {
  pool: Redis[];
  inUse: Set<Redis>;
  waiters: BlockingReaderWaiter[];
  isShuttingDown: () => boolean;
  setLastWaiterDepth: (n: number) => void;
  getLastWaiterDepth: () => number;
}

function mintBlockingReader(client: Redis, logger: Logger): Redis {
  const minted = client.duplicate({
    maxRetriesPerRequest: null,
    commandTimeout: undefined,
    // Re-enable resend on blocking XREADGROUP duplicates because ioredis drops
    // prevCommandQueue without rejecting when autoResendUnfulfilledCommands is false,
    // which would hang indefinite BLOCK readers across reconnects.
    autoResendUnfulfilledCommands: true,
  });
  // Log-only error listener so a mid-BLOCK socket error on a fresh
  // duplicate does not surface as an unhandled EventEmitter warning. The
  // minted instance is added to inUse exactly once, after the listener is
  // attached, preserving the idle+in-use ≤ MAX invariant.
  // `maxRetriesPerRequest: null` and `commandTimeout: undefined` keep
  // XREADGROUP BLOCK (including indefinite BLOCK 0) from being aborted
  // by the primary client's retry or command-timeout policy; finite
  // `blockMs` reads are already bounded by `xreadgroup`'s grace ceiling.
  minted.on("error", (err) => {
    logger.warn(
      `blocking reader error (mid-XREADGROUP): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });
  return minted;
}

/**
 * Acquire a blocking reader. Idle first; mint only while idle+in-use is
 * below MAX; otherwise wait until a reader is released (or abort/shutdown).
 * Returns null when the request is cancelled or the service is tearing down.
 */
export function acquireBlockingReader(
  refs: BlockingReaderPoolRefs,
  client: Redis,
  logger: Logger,
  signal?: AbortSignal,
): Promise<Redis | null> {
  if (refs.isShuttingDown() || signal?.aborted) {
    return Promise.resolve(null);
  }
  const idle = refs.pool.pop();
  if (idle) {
    refs.inUse.add(idle);
    return Promise.resolve(idle);
  }
  if (refs.inUse.size < BLOCKING_READER_POOL_MAX) {
    const minted = mintBlockingReader(client, logger);
    refs.inUse.add(minted);
    return Promise.resolve(minted);
  }
  return new Promise<Redis | null>((resolve) => {
    let settled = false;
    const settle = (reader: Redis | null) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(reader);
    };
    const onAbort = () => {
      const idx = refs.waiters.indexOf(waiter);
      if (idx !== -1) refs.waiters.splice(idx, 1);
      refs.setLastWaiterDepth(refs.waiters.length);
      settle(null);
    };
    const waiter: BlockingReaderWaiter = {
      resolve: (reader) => settle(reader),
      onAbort,
    };
    refs.waiters.push(waiter);
    const depth = refs.waiters.length;
    // Warn once when the queue becomes non-empty (0→N), not on every enqueue.
    if (refs.getLastWaiterDepth() === 0 && depth > 0) {
      logger.warn(
        `blocking reader pool saturated (waiters=${depth}, max=${BLOCKING_READER_POOL_MAX})`,
      );
    }
    refs.setLastWaiterDepth(depth);
    if (signal) {
      /* c8 ignore next 4 */
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Return a reader: hand off to a waiting poller if any; otherwise re-pool
 * (when under max and not shutting down) or close. Never re-pools after
 * teardown starts.
 */
export function releaseBlockingReader(
  refs: BlockingReaderPoolRefs,
  reader: Redis,
): void {
  refs.inUse.delete(reader);
  if (refs.isShuttingDown()) {
    try {
      reader.disconnect();
    } catch {
      // best-effort
    }
    return;
  }
  const waiter = refs.waiters.shift();
  if (waiter) {
    refs.setLastWaiterDepth(refs.waiters.length);
    refs.inUse.add(reader);
    waiter.resolve(reader);
    return;
  }
  if (refs.pool.length < BLOCKING_READER_POOL_MAX) {
    refs.pool.push(reader);
    return;
  }
  try {
    reader.disconnect();
  } catch {
    void reader.quit().catch(() => undefined);
  }
}

/**
 * Remove a reader from in-use and close it. Used when the reader's last
 * XREADGROUP failed (e.g. NOGROUP or socket error) so a broken connection
 * is never re-pooled for the next poll.
 */
export function discardBlockingReader(
  refs: BlockingReaderPoolRefs,
  reader: Redis,
  client?: Redis,
  logger?: Logger,
): void {
  refs.inUse.delete(reader);
  try {
    reader.disconnect();
  } catch {
    void reader.quit().catch(() => undefined);
  }
  if (refs.isShuttingDown() || refs.waiters.length === 0) {
    return;
  }
  if (refs.inUse.size >= BLOCKING_READER_POOL_MAX) {
    return;
  }
  const waiter = refs.waiters.shift();
  if (!waiter) return;
  refs.setLastWaiterDepth(refs.waiters.length);
  const idle = refs.pool.pop();
  if (idle) {
    refs.inUse.add(idle);
    waiter.resolve(idle);
    return;
  }
  if (client && logger) {
    try {
      const replacement = mintBlockingReader(client, logger);
      refs.inUse.add(replacement);
      waiter.resolve(replacement);
    } catch (err) {
      logger.warn(
        `discardBlockingReader: failed to mint replacement reader: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      waiter.resolve(null);
    }
    return;
  }
  waiter.resolve(null);
}

function parseStreamReply(
  reply: [string, [string, string[]][]][] | null,
  stream: string,
): StreamEntry[] {
  if (!Array.isArray(reply)) return [];
  const streamPart = reply.find(([s]) => s === stream) ?? reply[0];
  if (!streamPart) return [];
  return parseEntries(streamPart[1]);
}

function parseEntries(
  entries: [string, string[]][] | null | undefined,
): StreamEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: StreamEntry[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [id, fields] = entry;
    let data = "";
    if (Array.isArray(fields)) {
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (fields[i] === STREAM_FIELD) {
          data = fields[i + 1];
          break;
        }
      }
    }
    out.push({ id: String(id), data });
  }
  return out;
}

// --- Facade-friendly wrappers --------------------------------------------
// Each function takes a RedisService so the facade can re-export them.

/** Append an entry, return its id. Approximate-trims the stream to bound it.
 * When `ttlSec > 0`, pipelines `EXPIRE` in the same round-trip (best-effort). */
export async function xadd(
  redis: RedisService,
  stream: string,
  payload: string,
  ttlSec?: number,
): Promise<string> {
  const client = redis.getClient();
  if (
    ttlSec !== undefined &&
    ttlSec > 0 &&
    typeof client.pipeline === "function"
  ) {
    const pipe = client.pipeline();
    pipe.xadd(stream, "MAXLEN", "~", STREAM_MAXLEN, "*", STREAM_FIELD, payload);
    pipe.expire(stream, ttlSec);
    const results = await pipe.exec();
    if (!results || !results[0]) {
      throw new Error(`xadd pipeline failed for ${stream}`);
    }
    const [xaddErr, id] = results[0];
    if (xaddErr) throw xaddErr;
    if (id == null) {
      throw new Error(`xadd pipeline returned empty id for ${stream}`);
    }
    const expireErr = results[1]?.[0];
    if (expireErr) {
      redis
        .getLogger()
        .warn(
          `xadd: failed to set TTL (${ttlSec}s) on ${stream}: ${
            expireErr instanceof Error ? expireErr.message : String(expireErr)
          }`,
        );
    }
    return String(id);
  }
  const id = await client.xadd(
    stream,
    "MAXLEN",
    "~",
    STREAM_MAXLEN,
    "*",
    STREAM_FIELD,
    payload,
  );
  return String(id);
}

/**
 * Read up to `count` new (`>`) entries for this consumer, blocking up to
 * `blockMs` (`0` means block indefinitely per Redis `BLOCK 0`). Cancellable:
 * if `signal` is already aborted the call resolves to `[]` immediately without
 * a blocked read, so ownership loss / shutdown does not leave a read pinning
 * the stream.
 *
 * When `blockMs > 0`, the await is bounded by a grace window slightly longer
 * than `blockMs` (`blockMs + 1000`) so a disconnected Redis command eventually
 * settles. If the grace window elapses without a reply, the reader is
 * discarded (NOT returned to the idle pool) because its underlying socket is
 * presumed broken. When `blockMs <= 0` (indefinite `BLOCK 0`), no grace
 * timeout is applied because waiting indefinitely without a reply is valid.
 */
export async function xreadgroup(
  redis: RedisService,
  group: string,
  consumer: string,
  stream: string,
  count: number,
  blockMs: number,
  signal?: AbortSignal,
  opts?: { onAmbiguous?: () => void },
): Promise<StreamEntry[]> {
  const refs = redis.getBlockingReaderPoolRefs();
  if (signal?.aborted || refs.isShuttingDown()) return [];
  const reader = await acquireBlockingReader(
    refs,
    redis.getClient(),
    redis.getLogger(),
    signal,
  );
  if (!reader) return [];
  let failed = false;
  let interrupted = false;
  let ended = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const onInterrupt = () => {
    interrupted = true;
  };
  const onEnd = () => {
    interrupted = true;
    ended = true;
  };
  const detachInterruptListeners = () => {
    if (typeof reader.removeListener !== "function") return;
    reader.removeListener("close", onInterrupt);
    reader.removeListener("reconnecting", onInterrupt);
    reader.removeListener("end", onEnd);
  };

  try {
    // Blocking readers enable `autoResendUnfulfilledCommands: true`, so ioredis
    // can silently reconnect after a lost reply and resolve the original
    // promise with a later resent `XREADGROUP >` reply. Track mid-read socket
    // interruptions and defer to a PEL drain so stranded older entries (e.g.
    // `player_reconnect`) are recovered before newer resent entries run.
    if (typeof reader.on === "function") {
      reader.on("close", onInterrupt);
      reader.on("reconnecting", onInterrupt);
      reader.on("end", onEnd);
    }

    const readPromise = reader.xreadgroup(
      "GROUP",
      group,
      consumer,
      "COUNT",
      count,
      "BLOCK",
      blockMs,
      "STREAMS",
      stream,
      ">",
    ) as Promise<[string, [string, string[]][]][] | null>;

    // Only finite positive `blockMs` gets a grace ceiling (enough headroom over
    // `blockMs` for Redis to flush a legitimate slow reply while bounding how
    // long a hung socket can pin a pooled reader). `blockMs <= 0` (`BLOCK 0`)
    // waits indefinitely by contract, so we must not discard a healthy reader
    // after an arbitrary 1s silence.
    const awaitedRead =
      blockMs > 0
        ? Promise.race([
            readPromise,
            new Promise<never>((_, reject) => {
              timeoutId = setTimeout(() => {
                reject(new Error("xreadgroup grace timeout"));
              }, blockMs + 1000);
            }),
          ])
        : readPromise;

    const reply = await awaitedRead;
    if (interrupted) {
      redis
        .getLogger()
        .warn(
          `xreadgroup connection interrupted mid-read (group=${group}, stream=${stream}); deferring to PEL drain`,
        );
      opts?.onAmbiguous?.();
      return [];
    }
    if (reply !== null && !Array.isArray(reply)) {
      opts?.onAmbiguous?.();
      return [];
    }
    return parseStreamReply(reply, stream);
  } catch (err) {
    failed = true;
    discardBlockingReader(refs, reader, redis.getClient(), redis.getLogger());
    const errMsg = err instanceof Error ? err.message : String(err);
    redis
      .getLogger()
      .warn(`xreadgroup failed (group=${group}, stream=${stream}): ${errMsg}`);
    // NOGROUP without a connection interruption means Redis rejected the
    // command before delivering any entry — avoid pinning callers into an
    // immediate xautoclaim loop that would also fail with NOGROUP.
    if (interrupted || !errMsg.includes("NOGROUP")) {
      opts?.onAmbiguous?.();
    }
    return [];
  } finally {
    detachInterruptListeners();
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (!failed) {
      if (ended) {
        discardBlockingReader(
          refs,
          reader,
          redis.getClient(),
          redis.getLogger(),
        );
      } else {
        releaseBlockingReader(refs, reader);
      }
    }
  }
}

/** Ack processed entries; returns the number actually acknowledged. */
export async function xack(
  redis: RedisService,
  stream: string,
  group: string,
  ...ids: string[]
): Promise<number> {
  if (ids.length === 0) return 0;
  return redis.getClient().xack(stream, group, ...ids);
}

/** Delete entries by id (used after a dead-lettered entry is persisted). */
export async function xdel(
  redis: RedisService,
  stream: string,
  ...ids: string[]
): Promise<number> {
  if (ids.length === 0) return 0;
  return redis.getClient().xdel(stream, ...ids);
}

/** Create the consumer group (MKSTREAM if absent). Idempotent — a BUSYGROUP
 *  error (group already exists) is swallowed. */
export async function xgroupCreate(
  redis: RedisService,
  stream: string,
  group: string,
  opts: { mkStream?: boolean; startId?: string } = {},
): Promise<void> {
  const args: (string | number)[] = [
    "CREATE",
    stream,
    group,
    opts.startId ?? "0",
  ];
  if (opts.mkStream !== false) args.push("MKSTREAM");
  try {
    await (redis.getClient().xgroup as (...a: unknown[]) => Promise<unknown>)(
      ...args,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("BUSYGROUP")) throw err;
  }
}

/**
 * Atomically claim idle pending entries from failed consumers and reassign
 * them to `consumer`. Returns the next cursor (loop until it is "0-0") and the
 * entries transferred this call. Used on takeover so entries stranded in a
 * dead owner's PEL are picked up.
 */
export async function xautoclaim(
  redis: RedisService,
  stream: string,
  group: string,
  consumer: string,
  minIdleMs: number,
  startId: string,
  count: number,
): Promise<{ nextCursor: string; claimed: StreamEntry[] }> {
  const reply = (await (
    redis.getClient().xautoclaim as (...a: unknown[]) => Promise<unknown>
  )(stream, group, consumer, minIdleMs, startId, "COUNT", count)) as
    | [string, [string, string[]][], string[]?]
    | null;
  if (!Array.isArray(reply)) return { nextCursor: "0-0", claimed: [] };
  const [nextCursor, entries] = reply;
  return {
    nextCursor: String(nextCursor),
    claimed: parseEntries(entries),
  };
}

/** Explicitly claim specific pending ids for `consumer`. */
export async function xclaim(
  redis: RedisService,
  stream: string,
  group: string,
  consumer: string,
  minIdleMs: number,
  ...ids: string[]
): Promise<StreamEntry[]> {
  if (ids.length === 0) return [];
  const reply = (await (
    redis.getClient().xclaim as (...a: unknown[]) => Promise<unknown>
  )(stream, group, consumer, minIdleMs, ...ids)) as [string, string[]][] | null;
  return parseEntries(reply);
}

/** Delete a whole stream (match finish cleanup). */
export async function xdelStream(
  redis: RedisService,
  stream: string,
): Promise<void> {
  await redis.getClient().del(stream);
}

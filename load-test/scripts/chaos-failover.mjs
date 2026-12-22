// ============================================================
// C3 — failover chaos orchestrator (Node, OUTSIDE k6).
//
// Automated proof that a match survives its owner node being killed
// mid-flight. Drives the failover-match k6 scenario, kills the owner node
// (SIGKILL by default = honest chaos; lease-TTL expiry drives takeover),
// records the recovery timeline, and runs the pure C3 verdict
// (lib/failover-verdict.mjs) to print PASS / FAIL / INCONCLUSIVE.
//
// ONE CLOCK: every t_* and round_events[].t is stamped by THIS process's
// single monotonic clock (performance.now() anchored once at t_start), at
// the moment the orchestrator OBSERVES the event — never node clocks, Redis
// time, or k6 VU clocks — so every temporal comparison compares like-with-like.
//
// Round-event observation strategy: the orchestrator polls the canonical
// `match:state:<id>` (round index) and `match:owner:<id>` (`<nodeId>:<fence>`)
// from Redis. Each time it first observes a NEW round index it records one
// {t, eventId:`<matchId>:r<roundIndex>`, roundIndex, fence} — a single-source,
// single-clock observation. The verdict still dedupes by eventId, so mixing
// in client-sourced observations later stays safe.
//
// Requires: docker (compose multi up), a running k6, Redis reachable, and an
// ADMIN JWT for /health/cluster — supplied pre-minted via env
// CLUSTER_HEALTH_ADMIN_JWT, or minted here from the signing secret resolved as
// --jwt-secret > JWT_SECRET env > local-dev default (the default is for local
// docker runs only and triggers a loud warning). The ADMIN token is NEVER
// written into artifacts/logs; 401/403 are counted as harness auth failures,
// not health data.
//
// CLI:
//   node load-test/scripts/chaos-failover.mjs \
//     --api-lb http://localhost:8080 \
//     --nodes http://localhost:3011,http://localhost:3012,http://localhost:3013 \
//     --scenario load-test/scenarios/failover-match.js \
//     --kill-at-round 3 --kill-mode kill \
//     --steady-p95 28 --commit $(git rev-parse --short HEAD) \
//     --out-dir load-test/results
// ============================================================

import { spawn, execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import http from "node:http";
import https from "node:https";
import nodeCrypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  evaluateFailover,
  VERDICT,
  dedupeRoundEvents,
  deriveRecovery,
} from "../lib/failover-verdict.mjs";
import { validateCliThresholds } from "../lib/chaos-failover-cli.mjs";

const execFileP = promisify(execFile);
const requireFromApi = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const Redis = requireFromApi("ioredis");

// ---- args + single clock ----

// Scan argv sequentially (NOT in fixed pairs) so a standalone boolean flag
// (e.g. --allow-dev-jwt-secret) doesn't swallow the following option as its
// value. Supports both `--key value` and `--key=value`; a flag with no value
// (end of argv, or immediately followed by another --flag) becomes boolean true.
function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok?.startsWith("--")) continue;
    const body = tok.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[body] = next;
      i++; // consume the value
    } else {
      out[body] = true; // standalone boolean flag
    }
  }
  return out;
}
const args = parseArgs(process.argv);

const API_LB = (args["api-lb"] || "http://localhost:8080").replace(/\/$/, "");
const NODES = String(
  args.nodes ||
    "http://localhost:3011,http://localhost:3012,http://localhost:3013",
)
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);
const SCENARIO = args.scenario || "load-test/scenarios/failover-match.js";
const KILL_AT_ROUND = Number.parseInt(args["kill-at-round"] || "3", 10);
const KILL_MODE = args["kill-mode"] === "stop" ? "stop" : "kill"; // SIGKILL default
// Strict numeric coercion for CLI args. parseInt/parseFloat silently drop
// trailing junk ("5000ms" -> 5000, "1.2oops" -> 1.2); a missing value uses
// the supplied default. Returns the raw arg unchanged when it is the boolean
// `true` produced by parseArgs for a bare --flag (so the validator's
// !Number.isFinite check catches it as a type error rather than coercing
// `true` to NaN silently). Anything else goes through Number(raw), which
// returns NaN for trailing characters — the validator rejects NaN. Empty
// strings intentionally fall through to Number("") = 0 so the validator
// rejects them as a non-positive value rather than silently applying the
// default — the operator typed an empty value, that should be a loud error.
function parseStrict(raw, def) {
  if (raw === undefined || raw === null) return def;
  if (raw === true) return raw; // bare --flag, validator will reject
  return Number(raw);
}
// Verdict thresholds. All must be finite positive numbers — a NaN here reaches
// the oracle and makes it compare against NaN (see failover-verdict.mjs), which
// is a silent false FAIL. --steady-p95 is REQUIRED: without a steady-state
// baseline the answer-p95 spike gate has nothing to multiply, so we refuse to
// run rather than default it to 0 and fabricate a verdict.
const STEADY_P95 = parseStrict(args["steady-p95"], Number.NaN);
const ANSWER_P95_MULT = parseStrict(args["answer-p95-mult"], 5);
const RECOVER_MAX_MS = parseStrict(args["recover-max-ms"], 20000);
const RECONNECT_MIN = parseStrict(args["reconnect-min"], 0.99);
// --min-closes is a COUNT of closes; it must be a finite positive integer. The
// validator below enforces `Number.isInteger` via the per-row `integer` flag.
const MIN_CLOSES = parseStrict(args["min-closes"], 1);
const REDIS_URL = args["redis-url"] || "redis://localhost:6379";
const OUT_DIR = args["out-dir"] || "load-test/results";
const COMMIT = args.commit || "dev";
// ADMIN-token signing secret. A pre-minted CLUSTER_HEALTH_ADMIN_JWT needs no
// secret at all. Otherwise the secret MUST be supplied explicitly — via
// --jwt-secret or the container-injected JWT_SECRET env (the SAME value the API
// nodes run with). There is NO silent fallback: minting an ADMIN token from a
// hard-coded literal is a credential-in-source hazard, so the well-known
// local-dev secret is used ONLY when --allow-dev-jwt-secret is passed to opt in.
// With no source and no opt-in we refuse to mint or send any ADMIN token.
const DEV_JWT_SECRET = "arena-100-secret-key";
const preMintedAdminToken = process.env.CLUSTER_HEALTH_ADMIN_JWT || null;
const explicitJwtSecret = args["jwt-secret"] || process.env.JWT_SECRET || null;
// Opt-in ONLY on a truthy value: bare `--allow-dev-jwt-secret` (boolean true)
// or `--allow-dev-jwt-secret=true|1|yes`. An explicit `=false|0|no` must NOT
// enable the hard-coded dev secret just because the key is present.
const allowDevRaw = args["allow-dev-jwt-secret"];
const allowDevJwtSecret =
  allowDevRaw === true ||
  (typeof allowDevRaw === "string" && /^(true|1|yes)$/i.test(allowDevRaw));
let JWT_SECRET = explicitJwtSecret;
if (!preMintedAdminToken && !explicitJwtSecret) {
  if (!allowDevJwtSecret) {
    fatal(
      "no ADMIN token source: provide a pre-minted CLUSTER_HEALTH_ADMIN_JWT, or a " +
        "signing secret via --jwt-secret / JWT_SECRET env. For a local docker cluster " +
        "on the default secret, pass --allow-dev-jwt-secret to opt in explicitly.",
    );
  }
  JWT_SECRET = DEV_JWT_SECRET; // explicit local-dev opt-in only
}
const POLL_MS = parseStrict(args["poll-ms"], 500);
const OWNER_POLL_MS = parseStrict(args["owner-poll-ms"], 1000);
const RECOVER_TIMEOUT_MS = parseStrict(args["recover-timeout-ms"], 60000);
// The recover window above only bounds owner recovery + new-fence progress; a
// correct match can legitimately run far longer, so match-finish detection gets
// its own, longer deadline aligned with the scenario/k6 run duration.
const MATCH_FINISH_TIMEOUT_MS = parseStrict(args["match-finish-timeout-ms"], 300000);
// How long 3b waits for the match to reach the kill round (its OWN deadline,
// not the match-find deadline). If the match finishes or never reaches the kill
// round in this window the run is INCONCLUSIVE, not a mis-timed kill.
const KILL_ROUND_TIMEOUT_MS = parseStrict(args["kill-round-timeout-ms"], 120000);
// How long to wait for k6 to exit so its summary export exists. MUST cover the
// whole scenario (ramp + HOLD + teardown); the failover scenario HOLDs 6m by
// default, so this defaults well above that. Raise it (or lower HOLD) together.
const K6_WAIT_MS = parseStrict(args["k6-wait-ms"], 600000);

// Validate every numeric threshold/timeout up front. A NaN/0/negative here
// (e.g. `--kill-round-timeout-ms=abc`) silently becomes an immediate-aborted
// or inconclusive run with a useless "within NaNms" error message — the
// FAIL/skip path stays, but the operator gets no signal that the run was
// misconfigured. Use the SAME shape the threshold validation in
// failover-verdict.mjs uses: reject missing, boolean, NaN, non-finite, or
// non-positive values BEFORE any orchestration work, so the CLI fails loudly.
// A per-row `integer` flag additionally requires `Number.isInteger` — used
// for --min-closes (a count, not a rate). A per-row `max` adds an inclusive
// upper bound — used for --reconnect-min (a rate, so values > 1 are
// meaningless and would only be caught later by the oracle as
// invalid_artifact). The check order (positive → integer → max) is
// deliberate: an operator who types `--reconnect-min=-1.5` sees the
// positive-number error first, since that's the more fundamental invariant.
// `Infinity` means "no upper bound" so the existing rows stay valid.
//
// The validation logic itself lives in ../lib/chaos-failover-cli.mjs so the
// test suite can assert these cases (positive-before-max, inclusive bound,
// integer requirement) without importing this script — which
// unconditionally loads ioredis and connects to Redis at module load.
const cliRows = [
  ["--steady-p95", STEADY_P95, true, false, Infinity],
  ["--answer-p95-mult", ANSWER_P95_MULT, false, false, Infinity],
  ["--recover-max-ms", RECOVER_MAX_MS, false, false, Infinity],
  ["--reconnect-min", RECONNECT_MIN, false, false, 1],
  ["--min-closes", MIN_CLOSES, false, true, Infinity],
  ["--poll-ms", POLL_MS, false, false, Infinity],
  ["--owner-poll-ms", OWNER_POLL_MS, false, false, Infinity],
  ["--recover-timeout-ms", RECOVER_TIMEOUT_MS, false, false, Infinity],
  ["--match-finish-timeout-ms", MATCH_FINISH_TIMEOUT_MS, false, false, Infinity],
  ["--kill-round-timeout-ms", KILL_ROUND_TIMEOUT_MS, false, false, Infinity],
  ["--k6-wait-ms", K6_WAIT_MS, false, false, Infinity],
];
const cliReasons = validateCliThresholds(cliRows);
if (cliReasons.length > 0) fatal(cliReasons[0]);

// The single monotonic clock. t_start == 0 by definition.
const t0 = performance.now();
const T = () => Math.round(performance.now() - t0);

function log(msg) {
  console.log(`[chaos +${T()}ms] ${msg}`);
}
function fatal(msg) {
  console.error(`[chaos] FATAL: ${msg}`);
  process.exit(2);
}

// ---- admin token (never logged/persisted) ----

function mintAdminToken(secret) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) =>
    Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  const data = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({
    userId: "seed:admin",
    username: "admin",
    role: "ADMIN",
    iat: now,
    exp: now + 2 * 60 * 60,
  })}`;
  const sig = nodeCrypto
    .createHmac("sha256", secret)
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}
const adminToken = preMintedAdminToken || mintAdminToken(JWT_SECRET);
// True only when the operator explicitly opted into the built-in dev literal
// (--allow-dev-jwt-secret) to mint the token. Real/CI runs never trip this.
const usingDevJwtSecret = !preMintedAdminToken && JWT_SECRET === DEV_JWT_SECRET;
let authFailures = 0;

function request(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method || "GET",
        headers: opts.headers || {},
        timeout: opts.timeoutMs || 3000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.end();
  });
}

// Probe a node's ADMIN-protected /health/cluster. Returns the parsed data or
// null (auth failure / transport error), never throwing and never logging the
// token.
async function clusterHealth(nodeUrl) {
  let res;
  try {
    res = await request(`${nodeUrl}/api/v1/health/cluster`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
  } catch (_e) {
    return null;
  }
  if (res.status === 401 || res.status === 403) {
    authFailures += 1;
    return null;
  }
  if (res.status !== 200) return null;
  try {
    return JSON.parse(res.body).data;
  } catch (_e) {
    return null;
  }
}

// ---- redis ----

const redis = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 2 });
redis.on("error", (e) => console.error(`[chaos] redis error: ${e.message}`));

async function scanStateKeys(cursor = "0", keys = []) {
  const [next, batch] = await redis.scan(cursor, "MATCH", "match:state:*", "COUNT", 200);
  keys.push(...batch);
  return next === "0" ? keys : scanStateKeys(next, keys);
}

const ROUND_STATES = new Set(["ROUND_ACTIVE", "ROUND_EVALUATING", "ROUND_RESULT"]);

// Atomically read `match:state:<id>` and `match:owner:<id>` in ONE round-trip
// (MGET) so a recorded round's fence comes from the SAME snapshot as its round
// index — never a stale fence from a separate poll or an owner fallback.
async function readMatchSnapshot(matchId) {
  const [stateBlob, ownerRaw] = await redis.mget(
    `match:state:${matchId}`,
    `match:owner:${matchId}`,
  );
  let state = null;
  if (stateBlob) {
    try {
      const parsed = JSON.parse(stateBlob);
      const st = parsed.state || {};
      state = { status: st.status, currentRoundNo: st.currentRoundNo };
    } catch (_e) {
      /* malformed JSON in match:state — treat snapshot as unavailable */
    }
  }
  let owner = null;
  if (ownerRaw) {
    const idx = ownerRaw.lastIndexOf(":");
    if (idx >= 0) {
      const nodeId = ownerRaw.slice(0, idx);
      const fence = Number.parseInt(ownerRaw.slice(idx + 1), 10);
      if (nodeId && Number.isFinite(fence)) owner = { nodeId, fence };
    }
  }
  return { state, owner };
}

// `match:owner:<id>` = "<nodeId>:<fence>".
async function readOwner(matchId) {
  const raw = await redis.get(`match:owner:${matchId}`);
  if (!raw) return null;
  const idx = raw.lastIndexOf(":");
  if (idx < 0) return null;
  const nodeId = raw.slice(0, idx);
  const fence = Number.parseInt(raw.slice(idx + 1), 10);
  if (!nodeId || !Number.isFinite(fence)) return null;
  return { nodeId, fence };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- docker: resolve node -> container dynamically, verify before kill ----

async function dockerPs() {
  // name + published ports, e.g. "arena-api-1  0.0.0.0:3011->3001/tcp"
  const { stdout } = await execFileP("docker", [
    "ps",
    "--format",
    "{{.Names}}\t{{.Ports}}",
  ]);
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, ports = ""] = l.split("\t");
      return { name, ports };
    });
}

// Map a direct node URL's port to its container name via published ports, then
// VERIFY by probing that container's port for its self-reported nodeId.
async function resolveNodeContainers() {
  const ps = await dockerPs();
  return Promise.all(
    NODES.map(async (url) => {
      const port = new URL(url).port;
      const match = ps.find((c) => c.ports.includes(`:${port}->`));
      const health = await clusterHealth(url);
      return {
        url,
        port,
        container: match ? match.name : null,
        nodeId: health ? health.nodeId : null,
      };
    }),
  );
}

async function dockerKill(container, mode) {
  const cmd = mode === "stop" ? ["stop", container] : ["kill", container];
  await execFileP("docker", cmd);
}

// ---- child processes (samplers + k6) ----

const children = [];
function spawnChild(cmd, argv, opts = {}) {
  const child = spawn(cmd, argv, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  // A spawn failure (e.g. ENOENT: binary not on PATH) emits 'error'. With no
  // listener that becomes an uncaught EventEmitter exception that crashes the
  // orchestrator with no artifact. Always attach one; callers that need to
  // react (k6) add their own listener too.
  child.on("error", (e) => {
    log(`child '${cmd}' failed: ${e.code || ""} ${e.message}`.trim());
  });
  children.push(child);
  return child;
}
function killChildren() {
  for (const c of children) {
    try {
      c.kill("SIGTERM");
    } catch (_e) {
      /* already gone */
    }
  }
}
process.on("SIGINT", () => {
  killChildren();
  process.exit(130);
});

// ---- main orchestration ----

async function pollUntil(deadline, intervalMs, shouldStop, step) {
  let lastValue;
  while (Date.now() < deadline && !shouldStop()) {
    const res = await step();
    lastValue = res.value;
    if (res.done || Date.now() >= deadline || shouldStop()) {
      return lastValue;
    }
    await sleep(intervalMs);
  }
  return lastValue;
}

function spawnSamplers(topo, base) {
  const samplerDir = path.dirname(fileURLToPath(import.meta.url));
  for (const n of topo) {
    if (!n.nodeId) continue;
    spawnChild("node", [
      path.join(samplerDir, "sample-monitoring.mjs"),
      "--scenario", "failover",
      "--duration", "20m",
      "--api-url", n.url,
      "--redis-url", REDIS_URL,
      "--out-dir", OUT_DIR,
      "--out-name", `${base}.node-${n.nodeId}`,
    ]);
  }
}

function spawnK6(k6SummaryPath) {
  log(`spawning k6 ${SCENARIO} (RECONNECT=1, API_URL=${API_LB})`);
  const k6 = spawnChild(
    "k6",
    ["run", "-e", `API_URL=${API_LB}`, `--summary-export=${k6SummaryPath}`, SCENARIO],
    { env: { ...process.env, RECONNECT: "1" } },
  );
  let k6Done = false;
  let k6Exit = null;
  let k6SpawnError = null;
  let resolveDone;
  const donePromise = new Promise((r) => {
    resolveDone = r;
  });

  k6.on("exit", (code) => {
    k6Done = true;
    k6Exit = code;
    log(`k6 exited code=${code}`);
    resolveDone();
  });
  // k6 failing to spawn (e.g. k6 not installed) must not hang the wait loop for
  // the full K6_WAIT_MS: mark it done and remember the reason so step 7 aborts.
  k6.on("error", (e) => {
    k6Done = true;
    k6Exit = k6Exit ?? -1;
    k6SpawnError = e.message;
    log(`k6 spawn error: ${e.message}`);
    resolveDone();
  });
  k6.stdout.on("data", (d) => process.stdout.write(`[k6] ${d}`));
  k6.stderr.on("data", (d) => process.stderr.write(`[k6] ${d}`));

  return {
    isDone: () => k6Done,
    getExit: () => k6Exit,
    getSpawnError: () => k6SpawnError,
    waitUntilDone: (waitMs) => Promise.race([donePromise, sleep(waitMs)]),
  };
}

async function findLiveMatch(k6Ctrl, recordRound) {
  log(`waiting for a live match (IN_GAME)`);
  const findDeadline = Date.now() + 3 * 60 * 1000;
  let found = null;

  await pollUntil(
    findDeadline,
    POLL_MS,
    () => Boolean(found) || k6Ctrl.isDone(),
    async () => {
      const keys = await scanStateKeys();
      const ids = keys.map((k) => k.replace(/^match:state:/, ""));
      const snapshots = await Promise.all(
        ids.map(async (id) => ({ id, ...(await readMatchSnapshot(id)) })),
      );
      for (const { id, state: st, owner } of snapshots) {
        if (st && ROUND_STATES.has(st.status)) {
          const tMatchStarted = T();
          recordRound(id, st.currentRoundNo, owner);
          log(`live match ${id} @ round ${st.currentRoundNo}, owner=${owner?.nodeId}:${owner?.fence}`);
          found = { matchId: id, tMatchStarted, ownerBefore: owner };
          return { done: true, value: found };
        }
      }
      return { done: false, value: null };
    },
  );

  if (!found) fatal("no live IN_GAME match observed within the window");
  return found;
}

async function waitForKillRound(matchId, k6Ctrl, recordRound) {
  // Poll the round index until we reach the kill round, on this phase's OWN
  // deadline (NOT the match-find deadline, which 3a already partly consumed).
  log(`polling rounds until round >= ${KILL_AT_ROUND} to kill the owner`);
  const killRoundDeadline = Date.now() + KILL_ROUND_TIMEOUT_MS;
  let reachedKillRound = false;
  let aborted = null;

  await pollUntil(
    killRoundDeadline,
    POLL_MS,
    () => reachedKillRound || Boolean(aborted) || k6Ctrl.isDone(),
    async () => {
      const { state: st, owner } = await readMatchSnapshot(matchId);
      if (st) recordRound(matchId, st.currentRoundNo, owner);
      if (st?.status === "FINISHED") {
        aborted = `match ${matchId} FINISHED before reaching kill round ${KILL_AT_ROUND}`;
        return { done: true };
      }
      if (st && st.currentRoundNo >= KILL_AT_ROUND) {
        reachedKillRound = true;
        return { done: true };
      }
      return { done: false };
    },
  );

  if (!reachedKillRound && !aborted) {
    aborted = k6Ctrl.isDone()
      ? `k6 ended before reaching kill round ${KILL_AT_ROUND}`
      : `kill round ${KILL_AT_ROUND} not reached within ${KILL_ROUND_TIMEOUT_MS}ms`;
  }
  return aborted;
}

async function killOwnerNode(matchId, topo, initialOwner) {
  const ownerBefore = (await readOwner(matchId)) || initialOwner;
  if (!ownerBefore) fatal(`no match:owner for ${matchId} at kill time`);

  const ownerNode = topo.find((n) => n.nodeId === ownerBefore.nodeId);
  if (!ownerNode?.container) {
    return {
      ownerBefore,
      tKill: null,
      killedContainer: null,
      aborted: `cannot resolve container for owner nodeId=${ownerBefore.nodeId}`,
    };
  }

  // VERIFY the resolved container still reports the owner nodeId, THEN kill.
  const verify = await clusterHealth(ownerNode.url);
  if (verify?.nodeId !== ownerBefore.nodeId) {
    return {
      ownerBefore,
      tKill: null,
      killedContainer: null,
      aborted: `container ${ownerNode.container} reports nodeId=${verify?.nodeId}, expected ${ownerBefore.nodeId} — aborting (bystander safety)`,
    };
  }

  log(`killing owner container ${ownerNode.container} (nodeId=${ownerBefore.nodeId}, mode=${KILL_MODE})`);
  try {
    await dockerKill(ownerNode.container, KILL_MODE);
    return {
      ownerBefore,
      tKill: T(),
      killedContainer: ownerNode.container,
      aborted: null,
    };
  } catch (e) {
    return {
      ownerBefore,
      tKill: null,
      killedContainer: null,
      aborted: `docker ${KILL_MODE} ${ownerNode.container} failed: ${e.message}`,
    };
  }
}

async function probeAliveSurvivors(topo, killedContainer, currentAborted) {
  const targets = topo.filter(
    (n) => killedContainer == null || n.container !== killedContainer,
  );
  const probes = await Promise.all(
    targets.map(async (n) => ({ url: n.url, health: await clusterHealth(n.url) })),
  );
  const aliveAfter = [];
  let aborted = currentAborted;
  for (const { url, health } of probes) {
    if (health?.nodeId) {
      aliveAfter.push(health.nodeId);
    } else if (!aborted) {
      aborted = `cannot confirm survivor ${url} liveness post-kill (auth or transport failure)`;
      log(`ABORT (harness error, not a FAIL): ${aborted}`);
    }
  }
  return { aliveAfter, aborted };
}

function didStateCleanupFinish(roundEvents, tKill, ownerAfter) {
  return roundEvents.some(
    (e) => e.t > tKill && ownerAfter && e.fence === ownerAfter.fence,
  );
}

async function measureRecoveryAndFinish(
  matchId,
  tKill,
  ownerBefore,
  roundEvents,
  recordRound,
) {
  let ownerAfter = null;
  let tOwnerFlip = null;
  let matchFinished = false;
  let stateGone = false;

  // Phase A — RECOVER_TIMEOUT_MS bounds ONLY owner recovery + new-fence progress.
  const recoverDeadline = Date.now() + RECOVER_TIMEOUT_MS;
  let lastOwnerPoll = 0;
  await pollUntil(
    recoverDeadline,
    POLL_MS,
    () => matchFinished || stateGone,
    async () => {
      const { state: st, owner } = await readMatchSnapshot(matchId);
      if (st) recordRound(matchId, st.currentRoundNo, owner);

      if (Date.now() - lastOwnerPoll >= OWNER_POLL_MS) {
        lastOwnerPoll = Date.now();
        if (
          owner &&
          ownerAfter == null &&
          owner.fence > ownerBefore.fence &&
          owner.nodeId !== ownerBefore.nodeId
        ) {
          ownerAfter = owner;
          tOwnerFlip = T();
          log(`owner flip observed: ${owner.nodeId}:${owner.fence}`);
        }
      }

      if (st?.status === "FINISHED") {
        matchFinished = true;
        return { done: true };
      }
      if (!st) {
        stateGone = true;
        matchFinished = didStateCleanupFinish(roundEvents, tKill, ownerAfter);
        return { done: true };
      }
      return { done: false };
    },
  );

  // Phase B — match COMPLETION is not bounded by the recovery window.
  if (!matchFinished && !stateGone) {
    const finishDeadline = Date.now() + MATCH_FINISH_TIMEOUT_MS;
    await pollUntil(
      finishDeadline,
      POLL_MS,
      () => matchFinished || stateGone,
      async () => {
        const { state: st, owner } = await readMatchSnapshot(matchId);
        if (st) recordRound(matchId, st.currentRoundNo, owner);
        if (st?.status === "FINISHED") {
          matchFinished = true;
          return { done: true };
        }
        if (!st) {
          stateGone = true;
          matchFinished = didStateCleanupFinish(roundEvents, tKill, ownerAfter);
          return { done: true };
        }
        return { done: false };
      },
    );
  }

  return { ownerAfter, tOwnerFlip, matchFinished };
}

function readK6Summary(k6SummaryPath) {
  let reconnect = { successes: 0, unexpected_closes: 0, rate: 1.0, p95_ms: 0 };
  let answerP95 = null;
  if (!fs.existsSync(k6SummaryPath)) return { reconnect, answerP95 };

  try {
    const sum = JSON.parse(fs.readFileSync(k6SummaryPath, "utf8"));
    const m = sum.metrics || {};
    const succ = m.reconnect_success?.values || {};
    const rm = m.reconnect_ms?.values || {};
    const al = m.answer_result_latency_ms?.values || {};
    const closes = m.ws_unexpected_disconnect?.values?.count ?? 0;
    const passes = succ.passes ?? null;
    const fails = succ.fails ?? null;
    const successes = passes != null ? passes : Math.round((succ.rate ?? 0) * closes);
    const unexpected = passes != null && fails != null ? passes + fails : closes;
    reconnect = {
      successes,
      unexpected_closes: unexpected,
      rate: unexpected > 0 ? successes / unexpected : 1.0,
      p95_ms: rm["p(95)"] ?? 0,
    };
    answerP95 = al["p(95)"] ?? null;
  } catch (e) {
    log(`could not parse k6 summary: ${e.message}`);
  }
  return { reconnect, answerP95 };
}

function verdictExitCode(verdict) {
  if (verdict === VERDICT.PASS) return 0;
  if (verdict === VERDICT.INCONCLUSIVE) return 3;
  return 1;
}

async function waitForK6Exit(k6Ctrl, currentAborted) {
  log(`waiting for k6 to finish for the summary export (<= ${K6_WAIT_MS}ms)`);
  await k6Ctrl.waitUntilDone(K6_WAIT_MS);
  killChildren();
  if (k6Ctrl.getSpawnError() && !currentAborted) {
    const reason = `k6 failed to spawn (${k6Ctrl.getSpawnError()}) — no reconnect/answer data`;
    log(`ABORT (harness error, not a FAIL): ${reason}`);
    return reason;
  }
  if (!k6Ctrl.isDone() && !currentAborted) {
    const reason = `k6 did not finish before deadline (${K6_WAIT_MS}ms) — summary incomplete`;
    log(`ABORT (harness error, not a FAIL): ${reason}`);
    return reason;
  }
  return currentAborted;
}

function assembleArtifact({
  matchId,
  tMatchStarted,
  tKill,
  tOwnerFlip,
  ownerBefore,
  ownerAfter,
  aliveAfter,
  roundEvents,
  matchFinished,
  answerP95,
  reconnect,
  killedContainer,
  k6Exit,
  aborted,
}) {
  const canonicalEvents = dedupeRoundEvents(roundEvents);
  const recovery =
    ownerAfter != null && tKill != null
      ? deriveRecovery(canonicalEvents, tKill, ownerAfter.fence)
      : { tRecoverDerived: null };
  const tRecoverDerived = recovery.tRecoverDerived;

  return {
    t_start: 0,
    t_match_started: tMatchStarted ?? 0,
    t_kill: tKill ?? 0,
    t_owner_flip: tOwnerFlip ?? 0,
    t_recover: tRecoverDerived ?? 0,
    time_to_recover_ms:
      tRecoverDerived != null && tKill != null ? tRecoverDerived - tKill : 0,
    owner_before: ownerBefore || { nodeId: null, fence: null },
    owner_after: ownerAfter || { nodeId: null, fence: null },
    nodes_alive_after: aliveAfter,
    rounds_before: canonicalEvents.filter((e) => tKill != null && e.t <= tKill).length,
    rounds_after: canonicalEvents.filter((e) => tKill != null && e.t > tKill).length,
    round_events: roundEvents,
    duplicate_round_check: { passed: null, deduped_event_count: null, violations: [] },
    match_finished: matchFinished,
    answer_p95_failover_ms: answerP95,
    steady_state_p95_ms: STEADY_P95,
    reconnect: {
      successes: reconnect.successes,
      unexpected_closes: reconnect.unexpected_closes,
      rate: reconnect.rate,
      p95_ms: reconnect.p95_ms,
    },
    thresholds: {
      answer_p95_multiplier_max: ANSWER_P95_MULT,
      time_to_recover_max_ms: RECOVER_MAX_MS,
      reconnect_success_min: RECONNECT_MIN,
      min_unexpected_closes: MIN_CLOSES,
    },
    _meta: {
      matchId,
      killedContainer,
      killMode: KILL_MODE,
      authFailures,
      k6Exit,
      aborted,
    },
  };
}

async function main() {
  if (usingDevJwtSecret) {
    log(
      "WARN: --allow-dev-jwt-secret is set — minting the ADMIN /health/cluster token " +
        "with the built-in LOCAL-DEV secret. This is safe ONLY against a local docker " +
        "cluster started with the same default. For any shared/CI/prod cluster, inject " +
        "the real secret via JWT_SECRET or pass a pre-minted CLUSTER_HEALTH_ADMIN_JWT.",
    );
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `failover-${COMMIT}-${ts}`;
  const summaryPath = path.join(OUT_DIR, `${base}.summary.json`);
  const artifactPath = path.join(OUT_DIR, `${base}.failover.json`);

  log(`resolving node<->container topology`);
  const topo = await resolveNodeContainers();
  for (const n of topo) {
    log(`  ${n.url} -> container=${n.container || "?"} nodeId=${n.nodeId || "?"}`);
  }

  // 1. Spawn per-node + redis samplers (best-effort; failures are non-fatal).
  spawnSamplers(topo, base);

  // 2. Spawn k6 with RECONNECT on, pointed at the LB.
  const k6SummaryPath = path.join(OUT_DIR, `${base}.k6-summary.json`);
  const k6Ctrl = spawnK6(k6SummaryPath);

  // 3. Timeline state.
  const roundEvents = []; // {t, eventId, roundIndex, fence}
  const seenRound = new Set();
  function recordRound(id, roundNo, owner) {
    if (roundNo == null || seenRound.has(roundNo)) return;
    if (!owner || !Number.isFinite(owner.fence)) return;
    seenRound.add(roundNo);
    roundEvents.push({
      t: T(),
      eventId: `${id}:r${roundNo}`,
      roundIndex: roundNo,
      fence: owner.fence,
    });
  }

  // 3a + 3b. Find live match and wait for kill round.
  const { matchId, tMatchStarted, ownerBefore: initialOwner } = await findLiveMatch(
    k6Ctrl,
    recordRound,
  );
  let ownerBefore = initialOwner;
  let tKill = null;
  let killedContainer = null;
  let aborted = await waitForKillRound(matchId, k6Ctrl, recordRound);

  // 4 + 5. Resolve, verify, and kill the owner.
  if (!aborted) {
    ({ ownerBefore, tKill, killedContainer, aborted } = await killOwnerNode(
      matchId,
      topo,
      ownerBefore,
    ));
  }
  if (aborted) {
    log(`ABORT (harness error, not a FAIL): ${aborted}`);
  }

  // 6. Measure recovery.
  const probeRes = await probeAliveSurvivors(topo, killedContainer, aborted);
  const aliveAfter = probeRes.aliveAfter;
  aborted = probeRes.aborted;

  let ownerAfter = null;
  let tOwnerFlip = null;
  let matchFinished = false;
  if (tKill != null) {
    ({ ownerAfter, tOwnerFlip, matchFinished } = await measureRecoveryAndFinish(
      matchId,
      tKill,
      ownerBefore,
      roundEvents,
      recordRound,
    ));
  }

  // 7. Wait for k6 to finish, then read the summary for reconnect + answer p95.
  aborted = await waitForK6Exit(k6Ctrl, aborted);
  const { reconnect, answerP95 } = readK6Summary(k6SummaryPath);

  // 8. Assemble the artifact (single-clock timestamps throughout).
  const artifact = assembleArtifact({
    matchId,
    tMatchStarted,
    tKill,
    tOwnerFlip,
    ownerBefore,
    ownerAfter,
    aliveAfter,
    roundEvents,
    matchFinished,
    answerP95,
    reconnect,
    killedContainer,
    k6Exit: k6Ctrl.getExit(),
    aborted,
  });

  // 9. Run the pure verdict + fill duplicate_round_check from the oracle.
  const result = evaluateFailover(artifact);
  if (result.oracle) {
    artifact.duplicate_round_check = {
      passed: result.oracle.passed,
      deduped_event_count: result.oracle.deduped_event_count,
      violations: result.oracle.violations,
    };
  }
  artifact.verdict = aborted ? VERDICT.INCONCLUSIVE : result.verdict;

  fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2));
  fs.writeFileSync(
    summaryPath,
    JSON.stringify({ verdict: artifact.verdict, reasons: result.reasons, derived: result.derived, aborted }, null, 2),
  );

  log(`VERDICT: ${artifact.verdict}`);
  for (const r of result.reasons) log(`  - ${r.code}: ${r.detail}`);
  if (aborted) log(`  (harness aborted: ${aborted})`);
  log(`wrote ${artifactPath}`);

  await redis.quit();
  process.exit(verdictExitCode(artifact.verdict));
}

try {
  await main();
} catch (err) {
  killChildren();
  console.error(`[chaos] fatal: ${err.stack || err.message}`);
  process.exit(2);
}

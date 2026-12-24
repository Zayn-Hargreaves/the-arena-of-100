// ============================================================
// Guest-login helper — mints a real handshake token via the REST API.
//
// This is the *real* auth flow (POST /api/auth/guest), not a mocked
// JWT: it creates/reuses a User row so the handshake token maps to a
// user that can own RoomPlayer rows and be added to a match roster.
// (Signing tokens locally would skip user creation and break the
// foreign keys the room/match handlers rely on — see Plan A "Rủi ro".)
//
// Usernames are sanitized server-side: allowed chars [\p{L}\p{N}_\- *],
// length 3..20 after trim. Keep the ones we generate inside that range
// AND unique per concurrent socket (a reused username == same user ==
// the single-session kick fires and disconnects the older socket).
// ============================================================

import http from "k6/http";
import ws from "k6/ws";
import { sleep } from "k6";
import { ClientEvent, ServerEvent, NAMESPACE } from "./protocol.js";

const CSRF_COOKIE = "csrf_token";

// CsrfGuard is a stateless double-submit check: header `x-csrf-token`
// must equal the `csrf_token` cookie. The server sets that cookie with
// `Secure` whenever NODE_ENV=production (auth.controller.ts →
// shouldUseSecureCookies), and k6's cookie jar will not replay a Secure
// cookie over plain http — so against the production-mode docker cluster
// on http://localhost:8080 the jar is always empty and every mutating
// request 403s. Replay the cookie explicitly per request instead: the
// endpoint returns the very same value it put in the cookie, so the
// guard's header==cookie comparison still holds and nothing about the
// server's cookie policy has to be weakened for the load test.
function fetchCsrfToken(httpBase) {
  const res = http.get(`${httpBase}/auth/csrf-token`, {
    tags: { name: "auth/csrf-token" },
  });
  if (res.status !== 200) {
    return null;
  }
  try {
    return res.json().data?.csrfToken || null;
  } catch (_e) {
    return null;
  }
}

export function guestLogin(httpBase, username) {
  const csrfToken = fetchCsrfToken(httpBase);
  if (!csrfToken) {
    return null;
  }

  const res = http.post(
    `${httpBase}/auth/guest`,
    JSON.stringify({ username }),
    {
      headers: {
        "Content-Type": "application/json",
        "x-csrf-token": csrfToken,
      },
      cookies: { [CSRF_COOKIE]: csrfToken },
      tags: { name: "auth/guest" },
    },
  );

  if (res.status !== 200) {
    console.log(`guestLogin status: ${res.status}`);
    return null;
  }

  let body;
  try {
    body = res.json();
  } catch (_e) {
    return null;
  }

  if (!body?.data?.accessToken || !body.data.user) return null;

  // NOTE: never console.log `body` or `res.body` here. The guest-login
  // response carries a long-lived accessToken; logging it would expose
  // real JWTs to CI logs / artifact uploads.
  return {
    token: body.data.accessToken,
    userId: body.data.user.id,
    username: body.data.user.username,
  };
}

// Create a PRIVATE room over Socket.io as the host.
// Uses k6/ws (synchronous) so it works cleanly inside k6 setup().
// Returns { roomId, code } or null.
export function createRoom(
  wsBase,
  hostToken,
  { maxPlayers, timeLimit, timeoutMs = 10000 },
) {
  const url = `${wsBase}/socket.io/?EIO=4&transport=websocket`;
  const sioConnectPrefix = `40${NAMESPACE}`;
  const sioEventPrefix = `42${NAMESPACE},`;

  let result = null;
  let createSent = false;

  const res = ws.connect(url, {}, (socket) => {
    socket.setTimeout(() => {
      socket.close();
    }, timeoutMs);

    socket.on("message", (msg) => {
      if (typeof msg !== "string") return;

      // Engine.IO OPEN -> connect to the Socket.IO game namespace
      if (msg.startsWith("0")) {
        socket.send(`${sioConnectPrefix},`);
        return;
      }

      // Engine.IO PING -> PONG
      if (msg === "2") {
        socket.send("3");
        return;
      }

      // Socket.IO CONNECT ack -> authenticate
      if (
        msg === sioConnectPrefix ||
        msg.startsWith(`${sioConnectPrefix},`) ||
        msg.startsWith(`${sioConnectPrefix}{`)
      ) {
        socket.send(
          `42${NAMESPACE},${JSON.stringify([
            ClientEvent.AUTHENTICATE,
            { token: hostToken },
          ])}`,
        );
        return;
      }

      // Socket.IO EVENT
      if (msg.startsWith(sioEventPrefix)) {
        const bracketIdx = msg.indexOf("[", sioEventPrefix.length);
        if (bracketIdx === -1) return;

        let packet;
        try {
          packet = JSON.parse(msg.slice(bracketIdx));
        } catch (_e) {
          return;
        }
        if (!Array.isArray(packet)) return;

        const [event, payload] = packet;
        if (event === ServerEvent.AUTHENTICATED && !createSent) {
          createSent = true;
          socket.send(
            `42${NAMESPACE},${JSON.stringify([
              ClientEvent.CREATE_ROOM,
              {
                roomType: "PRIVATE",
                maxPlayers,
                timeLimit,
              },
            ])}`,
          );
          return;
        }

        if (event === ServerEvent.ROOM_CREATED) {
          if (payload?.roomId && payload.code) {
            result = { roomId: payload.roomId, code: payload.code };
          }
          socket.close();
          return;
        }

        if (event === ServerEvent.ERROR) {
          console.log(`createRoom socket error: ${JSON.stringify(payload)}`);
          socket.close();
        }
      }
    });

    socket.on("error", (e) => {
      console.log(`createRoom ws error: ${e.error()}`);
    });
  });

  if (!res || res.status !== 101) {
    return null;
  }

  return result;
}

export function verifyRoomExists(httpBase, roomCode) {
  const maxAttempts = 20; // 20 * 500ms = 10s
  for (let i = 0; i < maxAttempts; i++) {
    const res = http.get(`${httpBase}/rooms/code/${roomCode}`, {
      tags: { name: "rooms/check-ready" },
    });
    if (res.status === 200) {
      return true;
    }
    sleep(0.5);
  }
  return false;
}

// Poll until the room is IN_GAME (host finished START_MATCH) so drop-in
// spectators join as SPECTATOR rather than racing into a WAITING lobby.
// Default budget covers host warmup + START_MATCH + a small buffer.
export function waitForRoomInGame(
  httpBase,
  roomCode,
  { timeoutMs = 60000, intervalMs = 500 } = {},
) {
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  for (let i = 0; i < maxAttempts; i++) {
    const res = http.get(`${httpBase}/rooms/code/${roomCode}`, {
      tags: { name: "rooms/check-in-game" },
    });
    if (res.status === 200) {
      try {
        const body = res.json();
        const status = body?.data?.status || body?.status || null;
        if (status === "IN_GAME") return true;
      } catch (_e) {
        /* retry */
      }
    }
    sleep(intervalMs / 1000);
  }
  return false;
}

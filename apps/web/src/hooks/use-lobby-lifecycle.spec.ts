// F8 fix: regression test for the auto-join double-emit guard in
// `useLobbyLifecycle`. The hook's effect depends on `room`, which
// changes on every `PLAYER_JOINED` / presence tick. Without the
// `joinInFlightRef` guard, two rapid effect re-runs would both call
// `joinRoom(roomCode)` before the first one resolved, producing two
// `JOIN_ROOM` emits on the wire.
//
// The previous `cancelled` flag (still in the cleanup) only blocked
// the post-await `setJoining` / `setJoinError` calls; it did NOT
// cancel the in-flight `await joinRoom`. We verify here that the
// new ref-based guard emits `joinRoom` exactly once across a
// rapid sequence of room updates.

import React, { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomTerminatedError } from "@/stores/socket-store.helpers";

// We use a mutable holder for the mocked store state so the test
// can flip `room` between null and an object to simulate presence
// ticks / PLAYER_JOINED broadcasts.
type StoreSnapshot = {
  isConnected: boolean;
  roomTerminated: boolean;
  terminatedRoomCode: string | null;
  terminatedRoomId: string | null;
  terminatedMatchId: string | null;
  userId: string | null;
  username: string | null;
  room: {
    id: string;
    code: string;
    status: string;
    hostId: string;
    joinMode: string;
    players: unknown[];
  } | null;
  joinRoom: ReturnType<typeof vi.fn>;
};

const store: StoreSnapshot = {
  isConnected: true,
  roomTerminated: false,
  terminatedRoomCode: null,
  terminatedRoomId: null,
  terminatedMatchId: null,
  userId: "u1",
  username: "Alice",
  room: null,
  joinRoom: vi.fn(),
};

vi.mock("@/stores/socket-store", () => ({
  useSocketStore: Object.assign(
    (selector?: (state: StoreSnapshot) => unknown) => {
      const snapshot: StoreSnapshot = {
        isConnected: store.isConnected,
        roomTerminated: store.roomTerminated,
        terminatedRoomCode: store.terminatedRoomCode,
        terminatedRoomId: store.terminatedRoomId,
        terminatedMatchId: store.terminatedMatchId,
        userId: store.userId,
        username: store.username,
        room: store.room,
        joinRoom: store.joinRoom,
      };
      return selector ? selector(snapshot) : snapshot;
    },
    {
      getState: () => store,
    },
  ),
}));

import { useLobbyLifecycle } from "./use-lobby-lifecycle";

const flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("useLobbyLifecycle — F8 auto-join guard", () => {
  beforeEach(() => {
    store.isConnected = true;
    store.roomTerminated = false;
    store.terminatedRoomCode = null;
    store.terminatedRoomId = null;
    store.terminatedMatchId = null;
    store.userId = "u1";
    store.username = "Alice";
    store.room = null;
    store.joinRoom = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits joinRoom exactly once even when `room` flips null → object during a pending await", async () => {
    // Make the mock joinRoom a slow-resolving promise so the
    // second effect run can fire BEFORE the first await resolves.
    let resolveJoin: (() => void) | null = null;
    store.joinRoom = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveJoin = resolve;
        }),
    );

    const { rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ABC" } },
    );

    // First effect run fired joinRoom once.
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("ABC");

    // Simulate a rapid room-object update while the await is in
    // flight (presence tick or PLAYER_JOINED). The previous bug
    // would let a second `joinRoom` call through; the new
    // `joinInFlightRef` guard must block it.
    await act(async () => {
      store.room = {
        id: "r1",
        code: "ABC",
        status: "WAITING",
        hostId: "u1",
        joinMode: "PLAYER",
        players: [],
      };
    });
    rerender({ code: "ABC" });

    // Guard held: still exactly one call.
    expect(store.joinRoom).toHaveBeenCalledTimes(1);

    // Drain the in-flight.
    await act(async () => {
      resolveJoin?.();
      await flushPromises();
    });

    // After the in-flight resolves, the next re-render must NOT
    // re-emit (the `room.code === roomCode` short-circuit in the
    // hook handles this).
    rerender({ code: "ABC" });
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
  });

  it("allows a fresh joinRoom after a previous attempt completed (guard releases in finally)", async () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);

    const { rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ABC" } },
    );
    expect(store.joinRoom).toHaveBeenCalledTimes(1);

    // Drain the in-flight.
    await act(async () => {
      await flushPromises();
    });

    // Simulate a leave-then-rejoin: the store receives a room
    // update (e.g. PLAYER_LEFT), then the user leaves and
    // `room` is cleared. The guard should have been released
    // in the previous call's `finally`, so this legitimate
    // re-join must be allowed through.
    //
    // We have to flip room to a non-null value first so the
    // effect's dependency array sees a change when we then
    // flip it back to null.
    await act(async () => {
      store.room = {
        id: "r1",
        code: "ABC",
        status: "WAITING",
        hostId: "u1",
        joinMode: "PLAYER",
        players: [],
      };
    });
    rerender({ code: "ABC" });

    await act(async () => {
      store.room = null;
    });
    rerender({ code: "ABC" });

    expect(store.joinRoom).toHaveBeenCalledTimes(2);
    expect(store.joinRoom).toHaveBeenNthCalledWith(2, "ABC");
  });

  it("does not re-emit on the second effect run when room.code === roomCode (the existing short-circuit still holds)", async () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);
    store.room = {
      id: "r1",
      code: "ABC",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };

    renderHook(({ code }: { code: string }) => useLobbyLifecycle(code), {
      initialProps: { code: "ABC" },
    });

    // We start in the "already in room" state. The hook's
    // first short-circuit (`room.code === roomCode`) should
    // prevent joinRoom from being called at all.
    expect(store.joinRoom).not.toHaveBeenCalled();
  });

  it("does not auto-rejoin when the room is terminated and cleared to null", async () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);
    store.room = {
      id: "r1",
      code: "ABC",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ABC" } },
    );
    expect(store.joinRoom).not.toHaveBeenCalled();
    expect(result.current.isRoomTerminated).toBe(false);

    // Server emits ROOM_TERMINATED -> store clears room to null and sets
    // roomTerminated = true while LobbyPage waits 1500ms before redirecting.
    await act(async () => {
      store.room = null;
      store.roomTerminated = true;
    });
    rerender({ code: "ABC" });

    expect(store.joinRoom).not.toHaveBeenCalled();
    expect(result.current.isRoomTerminated).toBe(true);

    // Navigating client-side to a different room B while room A's
    // `roomTerminated` flag is still true must NOT block joining B.
    rerender({ code: "DEF" });

    expect(result.current.isRoomTerminated).toBe(false);
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("DEF");
  });

  it("still joins a new room B on fresh mount even if stale roomTerminated from room A is true", () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);
    store.room = null;
    store.roomTerminated = true;

    const { result } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "NEWROOM" } },
    );

    expect(result.current.isRoomTerminated).toBe(false);
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("NEWROOM");
  });

  it("marks current room terminated when initial joinRoom rejects due to termination, without blocking navigation to B", async () => {
    store.joinRoom = vi.fn().mockImplementation(async (code: string) => {
      if (code === "DEAD") {
        store.roomTerminated = true;
        store.terminatedRoomCode = "DEAD";
        throw new RoomTerminatedError(
          "Room terminated before join ACK",
          "room-dead",
          "DEAD",
        );
      }
    });
    store.room = null;
    store.roomTerminated = false;

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "DEAD" } },
    );
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("DEAD");

    await act(async () => {
      await flushPromises();
    });
    rerender({ code: "DEAD" });

    expect(result.current.isRoomTerminated).toBe(true);
    expect(store.joinRoom).toHaveBeenCalledTimes(1);

    // Switching client-side to room B emits joinRoom(B) without reloading.
    rerender({ code: "ALIVE" });
    expect(result.current.isRoomTerminated).toBe(false);
    expect(store.joinRoom).toHaveBeenCalledTimes(2);
    expect(store.joinRoom).toHaveBeenNthCalledWith(2, "ALIVE");
  });

  it("keeps timeout error in joinError and does NOT inherit room A termination when joinRoom(B) times out with stale roomTerminated", async () => {
    store.joinRoom = vi
      .fn()
      .mockRejectedValue(new Error("Join room timed out"));
    store.room = null;
    store.roomTerminated = true;
    store.terminatedRoomCode = "ROOMA";

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMB" } },
    );

    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("ROOMB");

    await act(async () => {
      await flushPromises();
    });
    rerender({ code: "ROOMB" });

    expect(result.current.isRoomTerminated).toBe(false);
    expect(result.current.joinError).toBe("Join room timed out");
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
  });

  it("does NOT mark room B terminated on timeout even when stale roomTerminated has null terminatedRoomCode", async () => {
    store.joinRoom = vi
      .fn()
      .mockRejectedValue(new Error("Join room timed out"));
    store.room = null;
    store.roomTerminated = true;
    store.terminatedRoomCode = null;

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMB" } },
    );

    await act(async () => {
      await flushPromises();
    });
    rerender({ code: "ROOMB" });

    expect(result.current.isRoomTerminated).toBe(false);
    expect(result.current.joinError).toBe("Join room timed out");
    expect(store.joinRoom).toHaveBeenCalledTimes(1);
  });

  it("marks room B terminated when B itself terminates during joinRoom(B) despite stale room A termination flag", async () => {
    store.joinRoom = vi.fn().mockImplementation(async (code: string) => {
      if (code === "ROOMB") {
        store.roomTerminated = true;
        store.terminatedRoomCode = "ROOMB";
        throw new RoomTerminatedError(
          "Room B terminated before join ACK",
          "room-b",
          "ROOMB",
        );
      }
    });
    store.room = null;
    store.roomTerminated = true;
    store.terminatedRoomCode = "ROOMA";

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMB" } },
    );

    await act(async () => {
      await flushPromises();
    });
    rerender({ code: "ROOMB" });

    expect(result.current.isRoomTerminated).toBe(true);
    expect(result.current.joinError).toBe("Room B terminated before join ACK");

    // Navigating onward to room C still emits joinRoom(C).
    rerender({ code: "ROOMC" });
    expect(result.current.isRoomTerminated).toBe(false);
    expect(store.joinRoom).toHaveBeenCalledTimes(2);
    expect(store.joinRoom).toHaveBeenNthCalledWith(2, "ROOMC");
  });

  it("does not inherit room B termination when navigating back to previously observed room A", async () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);
    store.room = {
      id: "r-a",
      code: "ROOMA",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );
    expect(result.current.isRoomTerminated).toBe(false);

    // Move to room B and observe B, then B terminates.
    await act(async () => {
      store.room = {
        id: "r-b",
        code: "ROOMB",
        status: "WAITING",
        hostId: "u1",
        joinMode: "PLAYER",
        players: [],
      };
    });
    rerender({ code: "ROOMB" });

    await act(async () => {
      store.room = null;
      store.roomTerminated = true;
      store.terminatedRoomCode = "ROOMB";
    });
    rerender({ code: "ROOMB" });
    expect(result.current.isRoomTerminated).toBe(true);

    // Navigate back to ROOMA while ROOMB's termination flag is still set.
    rerender({ code: "ROOMA" });
    expect(result.current.isRoomTerminated).toBe(false);
    expect(store.joinRoom).toHaveBeenCalledWith("ROOMA");
  });

  it("emits joinRoom(B) immediately when roomCode switches while joinRoom(A) is still pending and ignores A's late settlement", async () => {
    let rejectA!: (err: Error) => void;
    let resolveB!: () => void;
    store.joinRoom = vi.fn((code: string) => {
      if (code === "ROOMA") {
        return new Promise<void>((_, reject) => {
          rejectA = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveB = resolve;
      });
    });

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );

    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("ROOMA");
    expect(result.current.joining).toBe(true);

    // Switch to ROOMB while ROOMA's join is still in flight.
    rerender({ code: "ROOMB" });
    expect(store.joinRoom).toHaveBeenCalledTimes(2);
    expect(store.joinRoom).toHaveBeenNthCalledWith(2, "ROOMB");
    expect(result.current.joining).toBe(true);

    // ROOMA fails late; must NOT surface ROOMA's error or clear ROOMB's joining state.
    await act(async () => {
      rejectA(new Error("Join A timed out"));
      await flushPromises();
    });
    expect(result.current.joinError).toBeNull();
    expect(result.current.joining).toBe(true);

    // ROOMB resolves cleanly.
    await act(async () => {
      resolveB();
      await flushPromises();
    });
    expect(result.current.joining).toBe(false);
    expect(result.current.joinError).toBeNull();
  });

  it("keeps joinError null on B when join A fails with ROOM_NOT_FOUND after switching to B and B joins", async () => {
    let rejectA!: (err: Error) => void;
    let resolveB!: () => void;
    store.joinRoom = vi.fn((code: string) => {
      if (code === "ROOMA") {
        return new Promise<void>((_, reject) => {
          rejectA = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveB = resolve;
      });
    });

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );

    rerender({ code: "ROOMB" });

    await act(async () => {
      rejectA(new Error("ROOM_NOT_FOUND"));
      await flushPromises();
    });
    expect(result.current.joinError).toBeNull();
    expect(result.current.joining).toBe(true);

    store.room = {
      id: "r-b",
      code: "ROOMB",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };
    await act(async () => {
      resolveB();
      await flushPromises();
    });
    expect(result.current.joining).toBe(false);
    expect(result.current.joinError).toBeNull();
  });

  it("clears stale joinError when the target room hydrates externally", async () => {
    store.joinRoom = vi
      .fn()
      .mockRejectedValueOnce(new Error("Join room timed out"));

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );

    await act(async () => {
      await flushPromises();
    });
    expect(result.current.joinError).toBe("Join room timed out");

    store.room = {
      id: "r-a",
      code: "ROOMA",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };
    rerender({ code: "ROOMA" });
    expect(result.current.joinError).toBeNull();
    expect(result.current.joining).toBe(false);
  });

  it("clears stale joinError when switching to an already-hydrated room", async () => {
    store.joinRoom = vi
      .fn()
      .mockRejectedValueOnce(new Error("Join room timed out"));

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );

    await act(async () => {
      await flushPromises();
    });
    expect(result.current.joinError).toBe("Join room timed out");

    store.room = {
      id: "r-b",
      code: "ROOMB",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };
    rerender({ code: "ROOMB" });
    expect(result.current.joinError).toBeNull();
    expect(result.current.joining).toBe(false);
  });

  it("reuses the in-flight joinRoom promise under React StrictMode double-invoke and clears joining once resolved", async () => {
    let resolveJoin!: () => void;
    store.joinRoom = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveJoin = resolve;
        }),
    );

    const { result } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      {
        initialProps: { code: "ROOMA" },
        wrapper: ({ children }: { children: React.ReactNode }) =>
          React.createElement(StrictMode, null, children),
      },
    );

    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(store.joinRoom).toHaveBeenCalledWith("ROOMA");
    expect(result.current.joining).toBe(true);

    await act(async () => {
      resolveJoin();
      await flushPromises();
    });

    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(result.current.joining).toBe(false);
  });

  it("ignores stale joinRoom timeout after store already restored target room", async () => {
    let rejectJoin!: (err: Error) => void;
    store.joinRoom = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectJoin = reject;
        }),
    );

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );

    expect(store.joinRoom).toHaveBeenCalledTimes(1);
    expect(result.current.joining).toBe(true);

    // Room A is restored before the old joinRoom promise times out.
    store.room = {
      id: "r-a",
      code: "ROOMA",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };
    rerender({ code: "ROOMA" });
    expect(result.current.joining).toBe(false);
    expect(result.current.joinError).toBeNull();

    await act(async () => {
      rejectJoin(new Error("Join room timed out"));
      await flushPromises();
    });

    expect(result.current.joinError).toBeNull();
    expect(result.current.joining).toBe(false);
  });

  it("matches terminatedRoomId against the observed roomId when terminatedRoomCode is null", async () => {
    store.joinRoom = vi.fn().mockResolvedValue(undefined);
    store.room = {
      id: "room-a",
      code: "ROOMA",
      status: "WAITING",
      hostId: "u1",
      joinMode: "PLAYER",
      players: [],
    };

    const { result, rerender } = renderHook(
      ({ code }: { code: string }) => useLobbyLifecycle(code),
      { initialProps: { code: "ROOMA" } },
    );
    expect(result.current.isRoomTerminated).toBe(false);

    // Room B terminates while room is cleared and terminatedRoomCode is null:
    // observed room A must NOT be treated as terminated.
    await act(async () => {
      store.room = null;
      store.roomTerminated = true;
      store.terminatedRoomCode = null;
      store.terminatedRoomId = "room-b";
      store.terminatedMatchId = "match-b";
    });
    rerender({ code: "ROOMA" });
    expect(result.current.isRoomTerminated).toBe(false);

    // When terminatedRoomId matches observed room A, room A IS terminated.
    await act(async () => {
      store.terminatedRoomId = "room-a";
      store.terminatedMatchId = "match-a";
    });
    rerender({ code: "ROOMA" });
    expect(result.current.isRoomTerminated).toBe(true);
  });
});

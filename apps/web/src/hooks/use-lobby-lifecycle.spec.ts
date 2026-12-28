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

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// We use a mutable holder for the mocked store state so the test
// can flip `room` between null and an object to simulate presence
// ticks / PLAYER_JOINED broadcasts.
type StoreSnapshot = {
  isConnected: boolean;
  roomTerminated: boolean;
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
  userId: "u1",
  username: "Alice",
  room: null,
  joinRoom: vi.fn(),
};

vi.mock("@/stores/socket-store", () => ({
  useSocketStore: Object.assign(
    () => ({
      isConnected: store.isConnected,
      roomTerminated: store.roomTerminated,
      userId: store.userId,
      username: store.username,
      room: store.room,
      joinRoom: store.joinRoom,
    }),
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
        throw new Error("Room terminated before join ACK");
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
});

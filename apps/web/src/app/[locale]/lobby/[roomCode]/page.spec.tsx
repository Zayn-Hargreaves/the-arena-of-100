import "@testing-library/jest-dom/vitest";
import React, { Suspense } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomStatus } from "@arena/shared";

const h = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  setState: vi.fn(),
  toast: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));

vi.mock("@/stores/socket-store", () => ({
  useSocketStore: Object.assign(
    (selector?: (state: Record<string, unknown>) => unknown) =>
      selector ? selector(h.state) : h.state,
    {
      getState: () => h.state,
      setState: (...args: unknown[]) => h.setState(...args),
    },
  ),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: h.toast }),
}));

vi.mock("@/i18n/routing", () => ({
  useRouter: () => ({
    push: h.push,
    replace: h.replace,
    back: h.back,
  }),
}));

vi.mock("@/components/ui/app-shell-layout", () => ({
  AppShellLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="app-shell">{children}</div>
  ),
}));

vi.mock("@/components/atoms/room-code-card", () => ({
  RoomCodeCard: ({ roomCode }: { roomCode: string }) => (
    <div data-testid="room-code-card">{roomCode}</div>
  ),
}));

vi.mock("@/components/lobby", () => ({
  LobbyHeader: () => <div data-testid="lobby-header" />,
  LobbyPlayerGrid: () => <div data-testid="lobby-player-grid" />,
  LeaveRoomModal: () => null,
  LobbyCountdownOverlay: () => null,
  LobbyStartControls: () => <div data-testid="lobby-start-controls" />,
  LobbyProfessorBriefing: () => <div data-testid="lobby-professor-briefing" />,
}));

vi.mock("next-intl", () => ({
  useTranslations: (ns?: string) => (key: string) =>
    ns ? `${ns}.${key}` : key,
}));

import LobbyPage from "./page";

function baseState(overrides: Record<string, unknown> = {}) {
  return {
    userId: "u1",
    username: "Alice",
    isConnected: true,
    room: null,
    match: null,
    roomTerminated: false,
    roomTerminationMessage: null,
    terminatedRoomId: null,
    terminatedRoomCode: null,
    terminatedMatchId: null,
    joinRoom: vi.fn().mockResolvedValue(undefined),
    leaveRoom: vi.fn(),
    startMatch: vi.fn(),
    ...overrides,
  };
}

async function renderLobby(
  roomCode: string,
  params = Promise.resolve({ roomCode }),
) {
  let utils!: ReturnType<typeof render>;
  await act(async () => {
    utils = render(
      <Suspense fallback={<div>loading</div>}>
        <LobbyPage params={params} />
      </Suspense>,
    );
    await Promise.resolve();
  });
  return utils;
}

describe("LobbyPage — scoped room termination handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    h.state = baseState();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("toasts and redirects home when the active lobby roomCode is terminated", async () => {
    h.state = baseState({
      roomTerminated: true,
      roomTerminationMessage: "Room closed by admin",
      terminatedRoomId: "r1",
      terminatedRoomCode: "ROOMA",
    });

    await renderLobby("ROOMA");

    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        description: "Room closed by admin",
      }),
    );

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(h.push).toHaveBeenCalledWith("/");
  });

  it("ignores stale roomTerminated from another roomCode and does not clobber it on unmount", async () => {
    h.state = baseState({
      room: {
        id: "r2",
        code: "ROOMB",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room A closed",
      terminatedRoomId: "r1",
      terminatedRoomCode: "ROOMA",
    });

    const utils = await renderLobby("ROOMB");

    expect(h.toast).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(h.push).not.toHaveBeenCalled();

    utils.unmount();
    expect(h.setState).not.toHaveBeenCalled();
  });

  it("clears termination state on unmount only when non-idle and scoped to the unmounted roomCode", async () => {
    h.state = baseState({
      room: {
        id: "r1",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: null,
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
    });

    const idleUtils = await renderLobby("ROOMA");
    idleUtils.unmount();
    expect(h.setState).not.toHaveBeenCalled();

    h.state = baseState({
      roomTerminated: true,
      roomTerminationMessage: "Room A closed",
      terminatedRoomId: "r1",
      terminatedRoomCode: "ROOMA",
      terminatedMatchId: "m1",
    });

    const termUtils = await renderLobby("ROOMA");
    termUtils.unmount();
    expect(h.setState).toHaveBeenCalledWith({
      roomTerminated: false,
      roomTerminationMessage: null,
      terminatedRoomId: null,
      terminatedRoomCode: null,
      terminatedMatchId: null,
    });
  });

  it("preserves termination marker for session B on lobby A unmount when terminatedRoomCode is null", async () => {
    h.state = baseState({
      room: {
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room B closed",
      terminatedRoomId: "room-b",
      terminatedRoomCode: null,
      terminatedMatchId: "match-b",
    });

    const utils = await renderLobby("ROOMA");
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
    utils.unmount();
    expect(h.setState).not.toHaveBeenCalled();
  });

  it("clears termination marker on lobby A unmount when terminatedRoomCode is null and terminatedRoomId matches A", async () => {
    h.state = baseState({
      room: {
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room A closed",
      terminatedRoomId: "room-a",
      terminatedRoomCode: null,
      terminatedMatchId: "match-a",
    });

    const utils = await renderLobby("ROOMA");
    utils.unmount();
    expect(h.setState).toHaveBeenCalledWith({
      roomTerminated: false,
      roomTerminationMessage: null,
      terminatedRoomId: null,
      terminatedRoomCode: null,
      terminatedMatchId: null,
    });
  });

  it("preserves session B termination marker when switching A -> B on the same component with terminatedRoomCode=null", async () => {
    const roomAParams = Promise.resolve({ roomCode: "ROOMA" });
    const roomBParams = Promise.resolve({ roomCode: "ROOMB" });
    h.state = baseState({
      room: {
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
    });

    const utils = await renderLobby("ROOMA", roomAParams);

    // Switch to B and record termination for B without roomCode.
    h.state = baseState({
      room: {
        id: "room-b",
        code: "ROOMB",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-b",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room B closed",
      terminatedRoomId: "room-b",
      terminatedRoomCode: null,
      terminatedMatchId: "match-b",
    });

    await act(async () => {
      utils.rerender(
        <Suspense fallback={<div>loading</div>}>
          <LobbyPage params={roomBParams} />
        </Suspense>,
      );
      await Promise.resolve();
    });

    // A's cleanup must use A's captured session and NOT wipe B's marker.
    expect(h.setState).not.toHaveBeenCalled();
  });

  it("re-initializes sessionForCode under StrictMode so unmount clears A's marker and preserves B's when terminatedRoomCode=null", async () => {
    // Case 1: termination belongs to A -> cleared on final unmount after StrictMode replay.
    h.state = baseState({
      room: {
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room A closed",
      terminatedRoomId: "room-a",
      terminatedRoomCode: null,
      terminatedMatchId: "match-a",
    });

    let utilsA!: ReturnType<typeof render>;
    await act(async () => {
      utilsA = render(
        <React.StrictMode>
          <Suspense fallback={<div>loading</div>}>
            <LobbyPage params={Promise.resolve({ roomCode: "ROOMA" })} />
          </Suspense>
        </React.StrictMode>,
      );
      await Promise.resolve();
    });
    h.setState.mockClear();
    utilsA.unmount();
    expect(h.setState).toHaveBeenCalledWith({
      roomTerminated: false,
      roomTerminationMessage: null,
      terminatedRoomId: null,
      terminatedRoomCode: null,
      terminatedMatchId: null,
    });

    // Case 2: termination belongs to B -> preserved on A's final unmount under StrictMode.
    h.setState.mockClear();
    h.state = baseState({
      room: {
        id: "room-a",
        code: "ROOMA",
        status: RoomStatus.WAITING,
        hostId: "u1",
        roomType: "PRIVATE",
        maxPlayers: 10,
        currentMatchId: "match-a",
        countdownEndsAt: null,
        joinMode: "PLAYER",
        players: [],
      },
      roomTerminated: true,
      roomTerminationMessage: "Room B closed",
      terminatedRoomId: "room-b",
      terminatedRoomCode: null,
      terminatedMatchId: "match-b",
    });

    let utilsB!: ReturnType<typeof render>;
    await act(async () => {
      utilsB = render(
        <React.StrictMode>
          <Suspense fallback={<div>loading</div>}>
            <LobbyPage params={Promise.resolve({ roomCode: "ROOMA" })} />
          </Suspense>
        </React.StrictMode>,
      );
      await Promise.resolve();
    });
    utilsB.unmount();
    expect(h.setState).not.toHaveBeenCalled();
  });
});

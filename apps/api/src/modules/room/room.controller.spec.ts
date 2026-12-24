import { RoomController } from "./room.controller";
import { RoomService } from "./room.service";
import { RoomStatus } from "@arena/shared";
import { NotFoundException } from "@nestjs/common";

describe("RoomController", () => {
  let controller: RoomController;
  let service: RoomService;

  // Mock basic room
  const mockRoom = {
    id: "room-id-123",
    code: "ABCDEF",
    type: "PUBLIC",
    status: RoomStatus.WAITING,
    hostId: "user-id-host",
    maxPlayers: 100,
    timeLimit: 15,
    category: "ALL",
    currentMatchId: null as string | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // Mock room with detailed players list (for getRoom / getRoomByCode)
  const mockRoomWithDetailedPlayers = {
    ...mockRoom,
    players: [
      {
        id: "room-player-id",
        roomId: "room-id-123",
        userId: "user-id-host",
        joinedAt: new Date(),
        user: {
          id: "user-id-host",
          username: "host_player",
        },
      },
    ],
  };

  // Mock room with player count (for listPublicRooms)
  const mockRoomWithCount = {
    ...mockRoom,
    _count: {
      players: 1,
    },
  };

  beforeEach(() => {
    const mockRoomService = {
      getRoom: vi.fn(),
      getRoomByCode: vi.fn(),
      listPublicRooms: vi.fn(),
    };
    service = mockRoomService as unknown as RoomService;
    controller = new RoomController(service);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should be defined", () => {
    expect(controller).toBeDefined();
  });

  describe("listPublic", () => {
    it("should return public rooms successfully", async () => {
      const publicRooms = [mockRoomWithCount];
      vi.mocked(service.listPublicRooms).mockResolvedValue(publicRooms);

      const result = await controller.listPublic();

      expect(service.listPublicRooms).toHaveBeenCalled();
      expect(result).toEqual(publicRooms);
    });
  });

  describe("getRoom", () => {
    const roomId = "room-id-123";

    it("should return room by id successfully", async () => {
      vi.mocked(service.getRoom).mockResolvedValue(mockRoomWithDetailedPlayers);

      const result = await controller.getRoom(roomId);

      expect(service.getRoom).toHaveBeenCalledWith(roomId);
      expect(result).toEqual(mockRoomWithDetailedPlayers);
    });

    it("should handle not found room id", async () => {
      const error = new NotFoundException("Room not found");
      vi.mocked(service.getRoom).mockRejectedValue(error);

      await expect(controller.getRoom(roomId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe("getByCode", () => {
    const code = "ABCDEF";

    it("should return room by code successfully", async () => {
      vi.mocked(service.getRoomByCode).mockResolvedValue(
        mockRoomWithDetailedPlayers,
      );

      const result = await controller.getByCode(code);

      expect(service.getRoomByCode).toHaveBeenCalledWith(code);
      expect(result).toEqual(mockRoomWithDetailedPlayers);
    });

    it("should handle not found room code", async () => {
      const error = new NotFoundException("Room not found");
      vi.mocked(service.getRoomByCode).mockRejectedValue(error);

      await expect(controller.getByCode(code)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});

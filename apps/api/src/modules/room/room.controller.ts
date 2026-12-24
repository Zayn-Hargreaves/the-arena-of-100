// ============================================================
// Room Controller - REST Endpoints
// ============================================================

import { Controller, Get, Param } from "@nestjs/common";
import { RoomService } from "./room.service";
import { ApiTags, ApiOperation, ApiResponse } from "@nestjs/swagger";
import { Public } from "../../common/decorators/public.decorator";

@ApiTags("Rooms")
@Controller("rooms")
export class RoomController {
  constructor(private readonly roomService: RoomService) {}

  @Get("public")
  @Public()
  @ApiOperation({ summary: "Get all public game rooms" })
  @ApiResponse({ status: 200, description: "Return public rooms list" })
  async listPublic() {
    return this.roomService.listPublicRooms();
  }

  @Get(":roomId")
  @Public()
  @ApiOperation({ summary: "Get room details by ID" })
  @ApiResponse({ status: 200, description: "Return room details" })
  @ApiResponse({ status: 404, description: "Room not found" })
  async getRoom(@Param("roomId") roomId: string) {
    return this.roomService.getRoom(roomId);
  }

  @Get("code/:code")
  @Public()
  @ApiOperation({ summary: "Get room details by room code" })
  @ApiResponse({ status: 200, description: "Return room details" })
  @ApiResponse({ status: 404, description: "Room not found" })
  async getByCode(@Param("code") code: string) {
    return this.roomService.getRoomByCode(code);
  }
}

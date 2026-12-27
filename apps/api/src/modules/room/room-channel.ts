export const ROOM_MEMBERSHIP_CHANNEL_PREFIX = "room-sub:";

export function getRoomMembershipChannel(
  roomId: string,
  userId: string,
  membershipId: string,
): string {
  return `${ROOM_MEMBERSHIP_CHANNEL_PREFIX}${roomId}:${userId}:${membershipId}`;
}

export function getUserRoomMembershipChannelPrefix(
  roomId: string,
  userId: string,
): string {
  return `${ROOM_MEMBERSHIP_CHANNEL_PREFIX}${roomId}:${userId}:`;
}

import { z } from "zod";
import { ApiProperty } from "@nestjs/swagger";
import { AVATAR_SEEDS, type AvatarSeed } from "@arena/shared";
import { sanitizeNickname } from "../../../common/moderation";

export const guestLoginSchema = z.object({
  username: z
    .string()
    .max(256)
    .transform((value, ctx) => {
      const sanitized = sanitizeNickname(value);
      if (sanitized === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid username",
        });
        return z.NEVER;
      }
      return sanitized;
    }),
  avatar: z.enum(AVATAR_SEEDS).optional(),
  // Temporary migration field for legacy clients that still hold
  // `guestSecret:<nickname>` in localStorage before receiving the HttpOnly cookie.
  guestSecret: z.string().min(1).max(128).optional(),
});

export type GuestLoginInput = z.infer<typeof guestLoginSchema>;

export class GuestLoginDto implements GuestLoginInput {
  @ApiProperty({
    example: "guest_player",
    description: "The unique guest username chosen by the user",
    minLength: 3,
    maxLength: 256,
  })
  username!: string;

  @ApiProperty({
    enum: AVATAR_SEEDS,
    example: "jellyfrog",
    description: "Optional avatar seed chosen by the user",
    required: false,
  })
  avatar?: AvatarSeed;

  @ApiProperty({
    description:
      "Legacy guest secret accepted during migration when no HttpOnly cookie is present",
    required: false,
    maxLength: 128,
  })
  guestSecret?: string;
}

// ============================================================
// Calendar-date helpers — re-exported from @arena/shared.
//
// Kept out of the DTO modules so the Prisma seed scripts (run under plain
// `tsx`, without the NestJS decorator/metadata runtime) can import them
// without dragging in @nestjs/swagger.
// ============================================================

export { DATE_KEY_PATTERN, isRealUtcDate } from "@arena/shared";

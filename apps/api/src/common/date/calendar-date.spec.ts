import { describe, expect, it } from "vitest";
import { DATE_KEY_PATTERN, isRealUtcDate } from "./calendar-date";

describe("calendar-date re-exports", () => {
  it("re-exports DATE_KEY_PATTERN and isRealUtcDate from @arena/shared", () => {
    expect(DATE_KEY_PATTERN.test("2026-12-21")).toBe(true);
    expect(DATE_KEY_PATTERN.test("2026-12-2")).toBe(false);
    expect(isRealUtcDate("2026-12-21")).toBe(true);
    expect(isRealUtcDate("2026-02-30")).toBe(false);
  });
});

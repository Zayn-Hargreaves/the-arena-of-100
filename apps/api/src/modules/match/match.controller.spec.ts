import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatchController } from "./match.controller";
import type { MatchService } from "./match.service";

describe("MatchController", () => {
  let controller: MatchController;
  let matchService: {
    createMatch: ReturnType<typeof vi.fn>;
    getMatchResults: ReturnType<typeof vi.fn>;
    getMatch: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    matchService = {
      createMatch: vi.fn(),
      getMatchResults: vi.fn(),
      getMatch: vi.fn(),
    };
    controller = new MatchController(matchService as unknown as MatchService);
  });

  it("delegates createFromRoom to matchService.createMatch", async () => {
    const expected = { id: "m1", roomId: "r1" };
    matchService.createMatch.mockResolvedValueOnce(expected);

    const result = await controller.createFromRoom("r1");

    expect(matchService.createMatch).toHaveBeenCalledWith("r1");
    expect(result).toBe(expected);
  });

  it("delegates getMatchResults to matchService.getMatchResults", async () => {
    const expected = { matchId: "m1", rankings: [] };
    matchService.getMatchResults.mockResolvedValueOnce(expected);

    const result = await controller.getMatchResults("m1");

    expect(matchService.getMatchResults).toHaveBeenCalledWith("m1");
    expect(result).toBe(expected);
  });

  it("delegates getMatch to matchService.getMatch", async () => {
    const expected = { id: "m1", status: "ACTIVE" };
    matchService.getMatch.mockResolvedValueOnce(expected);

    const result = await controller.getMatch("m1");

    expect(matchService.getMatch).toHaveBeenCalledWith("m1");
    expect(result).toBe(expected);
  });
});

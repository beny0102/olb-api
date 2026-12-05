import { describe, expect, it } from "vitest";
import {
  DEFAULT_RULES,
  finishEligibility,
  finishError,
  initialState,
  normalizeRules,
  type GameState,
  type HalfInning,
  type InningLine,
} from "@olb/contract/domain";

interface StateInput {
  inning: number;
  half: HalfInning;
  score: { home: number; away: number };
}

/**
 * A projection whose score and closed half come from `linescore`, which is
 * what the domain reads. The half in progress is the one after the last
 * closed half, as the fold would leave it.
 */
function state(overrides: StateInput): GameState {
  const innings: InningLine[] = Array.from(
    { length: Math.max(overrides.inning, 9) },
    (_, index) => ({ inning: index + 1, away: null, home: null }),
  );
  const closed = overrides.half === "bottom" ? "bottom" : "top";
  innings[overrides.inning - 1] = {
    inning: overrides.inning,
    away: overrides.score.away,
    home: closed === "bottom" ? overrides.score.home : null,
  };

  return {
    ...initialState,
    status: "live",
    inning: overrides.inning + (closed === "bottom" ? 1 : 0),
    half: closed === "bottom" ? "top" : "bottom",
    score: overrides.score,
    linescore: {
      innings,
      awayTotal: overrides.score.away,
      homeTotal: overrides.score.home,
      hasData: true,
    },
    rules: null,
  };
}

describe("finishEligibility", () => {
  it("completes after nine innings with a winner", () => {
    const eligibility = finishEligibility(
      state({ inning: 9, half: "bottom", score: { home: 3, away: 2 } }),
      DEFAULT_RULES,
    );
    expect(eligibility.canComplete).toBe(true);
  });

  it("completes at 8.5 when the home team leads", () => {
    const eligibility = finishEligibility(
      state({ inning: 9, half: "top", score: { home: 2, away: 1 } }),
      DEFAULT_RULES,
    );
    expect(eligibility.canComplete).toBe(true);
  });

  it("does not complete at 9.5 with a visitor lead", () => {
    const eligibility = finishEligibility(
      state({ inning: 10, half: "top", score: { home: 0, away: 1 } }),
      DEFAULT_RULES,
    );
    expect(eligibility.canComplete).toBe(false);
    expect(eligibility.reasons).toContain(
      "The home team must bat before the game can complete.",
    );
  });

  it("rejects a tie after regulation", () => {
    const eligibility = finishEligibility(
      state({ inning: 10, half: "top", score: { home: 2, away: 2 } }),
      DEFAULT_RULES,
    );
    expect(eligibility.canComplete).toBe(false);
  });

  it("rejects a first-inning state", () => {
    const eligibility = finishEligibility(
      state({ inning: 1, half: "top", score: { home: 0, away: 0 } }),
      DEFAULT_RULES,
    );
    expect(eligibility.canComplete).toBe(false);
  });

  it("shortens after five innings only with a winner", () => {
    const winner = state({ inning: 5, half: "bottom", score: { home: 1, away: 0 } });
    const tied = state({ inning: 5, half: "bottom", score: { home: 1, away: 1 } });
    expect(finishEligibility(winner, DEFAULT_RULES).canShorten).toBe(true);
    expect(finishEligibility(tied, DEFAULT_RULES).canShorten).toBe(false);
  });

  it("uses the configured regulation, not a hardcoded nine", () => {
    const seven = normalizeRules({ innings: 7 });
    const complete = state({ inning: 7, half: "bottom", score: { home: 2, away: 1 } });
    const early = state({ inning: 6, half: "bottom", score: { home: 2, away: 1 } });
    expect(finishEligibility(complete, seven).canComplete).toBe(true);
    expect(finishEligibility(early, seven).canComplete).toBe(false);
  });
});

describe("finishError", () => {
  it("returns null when the reason can end the game", () => {
    expect(
      finishError(
        state({ inning: 9, half: "bottom", score: { home: 3, away: 2 } }),
        "completed",
        DEFAULT_RULES,
      ),
    ).toBeNull();
    expect(
      finishError(
        state({ inning: 5, half: "bottom", score: { home: 1, away: 0 } }),
        "shortened",
        DEFAULT_RULES,
      ),
    ).toBeNull();
  });

  it("explains why completed or shortened cannot end the game yet", () => {
    const first = state({ inning: 1, half: "top", score: { home: 0, away: 0 } });
    expect(finishError(first, "completed", DEFAULT_RULES)).toMatch(/needs 9 innings/);
    expect(finishError(first, "shortened", DEFAULT_RULES)).toMatch(
      /needs at least 5 innings/,
    );
  });

  it("explains a shortened tie instead of accepting it", () => {
    const tied = state({ inning: 5, half: "bottom", score: { home: 1, away: 1 } });
    expect(finishError(tied, "shortened", DEFAULT_RULES)).toMatch(/cannot end in a tie/);
  });
});

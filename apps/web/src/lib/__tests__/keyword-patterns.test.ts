import { describe, expect, it } from "vitest";
import { keywordPatterns, patternLabel } from "../engine/keyword-patterns";

describe("keyword pattern views", () => {
  it("keeps overlapping service names and branded terms separate across towns", () => {
    const domains = ["Bromley", "Bromley Common", "Lee"].map((location) => ({ location }));
    const phrases = ["locksmith bromley", "locksmith bromley common", "locksmith in bromley",
      "br2 locksmith bromley common", "fleet locksmith", "locksmith near me", "locksmith near me"];
    const result = keywordPatterns(domains, phrases.map((keyword) => ({ keyword })));
    expect(Object.fromEntries(result.counts)).toEqual({
      "locksmith {location}": 2, "locksmith in {location}": 1, "{postcode} locksmith {location}": 1,
      "fleet locksmith": 1, "locksmith near me": 2,
    });
    expect(patternLabel("lockout {location}", "Lockout London")).toBe("Lockout London");
  });
});

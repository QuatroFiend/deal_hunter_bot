import { describe, expect, it } from "vitest";
import { classifyCandidate } from "../../src/modules/filtering/classify.js";

describe("classifyCandidate (limit 30 000)", () => {
  it("unknown price never alerts", () => expect(classifyCandidate(null, 30000).kind).toBe("PRICE_UNKNOWN"));
  it("above limit is excluded", () => expect(classifyCandidate(30001, 30000).kind).toBe("PRICE_ABOVE_LIMIT"));
  it("equal to limit alerts as STANDARD", () => expect(classifyCandidate(30000, 30000)).toMatchObject({ kind: "ALERT", level: "STANDARD" }));
  it("20 000 is SUPER_HOT", () => expect(classifyCandidate(20000, 30000)).toMatchObject({ kind: "ALERT", level: "SUPER_HOT" }));
});

import { describe, expect, it } from "vitest";
import { pricePriority } from "../../src/modules/filtering/price-priority.js";

describe("pricePriority (limit 30 000)", () => {
  it.each([
    [30000, "STANDARD"], // equal to limit is allowed
    [27001, "STANDARD"],
    [27000, "INTERESTING"], // exactly 10%
    [24000, "HOT"], // exactly 20%
    [21000, "SUPER_HOT"], // exactly 30%
    [10000, "SUPER_HOT"],
  ])("%d -> %s", (price, level) => expect(pricePriority(30000, price)?.level).toBe(level));

  it("above the limit is excluded", () => expect(pricePriority(30000, 30001)).toBeNull());
});

import { describe, expect, it } from "vitest";
import { parseRubPrice } from "../../src/marketplaces/avito/price.js";

describe("parseRubPrice", () => {
  it.each([
    ["28 500 ₽", 28500],
    ["28 500 ₽", 28500],
    ["1 250 000 ₽", 1250000],
    ["950 ₽", 950],
    [" 29 990 ₽ ", 29990],
  ])("%j -> %d", (raw, expected) => expect(parseRubPrice(raw)).toBe(expected));

  it.each(["Цена не указана", "от 28 000 ₽", "28 000 ₽ в месяц", "28 000", "0 ₽", "", null, "28 00 ₽"])(
    "%j -> null",
    (raw) => expect(parseRubPrice(raw)).toBeNull(),
  );
});

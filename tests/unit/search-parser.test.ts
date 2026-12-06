import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSearchPage } from "../../src/marketplaces/avito/search-parser.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

describe("parseSearchPage — trimmed real fixture", () => {
  const res = parseSearchPage(fixture("avito-search-trimmed.html"));
  if (res.status !== "OK") throw new Error(`expected OK, got ${res.status}`);
  const byId = new Map(res.cards.map((c) => [c.externalId, c]));

  it("reads real cards with id, absolute url, price, time label and position", () => {
    expect(byId.get("8587393444")).toMatchObject({
      url: "https://www.avito.ru/velikiy_novgorod/telefony/iphone_15_pro_512_gb_sim_esim_8587393444",
      title: "iPhone 15 Pro, 512 ГБ, SIM + eSIM",
      price: 28500,
      timeRaw: "1 час назад",
      position: 1,
    });
    expect(byId.get("8610266342")?.price).toBe(27490);
  });

  it("keeps unknown price as null instead of guessing", () => {
    expect(byId.get("9000000001")).toMatchObject({ price: null, priceRaw: "Цена не указана" });
  });

  it("falls back to URL id and handles non-breaking spaces", () => {
    expect(byId.get("9000000003")?.price).toBe(19990);
  });

  it("drops id conflicts and foreign hosts with a warning", () => {
    expect(byId.has("9000000002")).toBe(false);
    expect(byId.has("9000000999")).toBe(false);
    expect(byId.has("9000000004")).toBe(false);
    expect(res.warnings.join("\n")).toMatch(/ID conflict/);
    expect(res.warnings.join("\n")).toMatch(/foreign host/);
  });

  it("ignores cards outside catalog-serp (recommendations)", () => {
    expect(byId.has("9000000005")).toBe(false);
  });

  it("ids are strings", () => {
    for (const c of res.cards) expect(typeof c.externalId).toBe("string");
  });
});

describe("parseSearchPage — page states", () => {
  it("empty serp is EMPTY, not an error and not a baseline reset", () => {
    expect(parseSearchPage(fixture("avito-search-empty.html")).status).toBe("EMPTY");
  });
  it("page without serp is NO_SERP", () => {
    expect(parseSearchPage(fixture("avito-no-serp.html")).status).toBe("NO_SERP");
  });
});

// Full saved page: local only (tests/fixtures/local is git-ignored)
const full = new URL("../fixtures/local/avito-search-full.html", import.meta.url);
describe.skipIf(!existsSync(full))("parseSearchPage — full local page", () => {
  it("reads all 50 cards with prices", () => {
    const res = parseSearchPage(readFileSync(full, "utf8"));
    expect(res.status).toBe("OK");
    if (res.status !== "OK") return;
    expect(res.cards).toHaveLength(50);
    expect(res.cards.every((c) => c.price !== null)).toBe(true);
    expect(res.warnings).toEqual([]);
  });
});

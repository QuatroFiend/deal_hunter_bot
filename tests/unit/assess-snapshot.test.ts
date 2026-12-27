import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assessSnapshot, unreadablePrices } from "../../src/modules/monitoring/assess-snapshot.js";
import { parseRubPrice } from "../../src/marketplaces/avito/price.js";
import { analyzeSnapshotHtml } from "../../src/modules/monitoring/take-snapshot.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const URL_OK = "https://www.avito.ru/moskva/telefony?s=104&presentationType=serp";
const EMPTY_MOBILE = '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>';

const snap = (html: string, extra: Partial<{ pageUrl: string; timedOut: boolean; docLoaded: boolean }> = {}) => ({
  pageUrl: URL_OK,
  timedOut: false,
  docLoaded: true,
  ...analyzeSnapshotHtml(html),
  ...extra,
});

describe("assessSnapshot — decision table for a loaded search page", () => {
  it("results with cards -> OK (baseline + ACTIVE)", () => {
    const a = assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html")));
    expect(a.kind).toBe("OK");
    if (a.kind === "OK") expect(a.cards).toHaveLength(10);
  });

  it("valid but empty results -> EMPTY (not an invalid link)", () => {
    expect(assessSnapshot(snap(EMPTY_MOBILE)).kind).toBe("EMPTY");
  });

  it("results in an unknown card layout -> UNSUPPORTED_LAYOUT, not EMPTY and not PARSE_ERROR", () => {
    const html = fixture("avito-mobile-cars-trimmed.html").replace(/item-wrapper\(/g, "future-card(");
    expect(assessSnapshot(snap(html)).kind).toBe("UNSUPPORTED_LAYOUT");
    expect(assessSnapshot(snap(fixture("avito-mobile-unsupported.html"))).kind).toBe("UNSUPPORTED_LAYOUT");
  });

  it("IP check page -> FIREWALL", () => {
    expect(assessSnapshot(snap(fixture("avito-firewall.html"))).kind).toBe("FIREWALL");
  });

  it("redirect away from Avito -> OFF_SITE", () => {
    expect(assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html"), { pageUrl: "https://evil.example/x" }))).toEqual({
      kind: "OFF_SITE",
      host: "evil.example",
    });
  });

  it("page still loading when the wait ran out -> LOAD_ERROR", () => {
    expect(assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html"), { timedOut: true })).kind).toBe("LOAD_ERROR");
    expect(assessSnapshot(snap(fixture("avito-no-serp.html"), { timedOut: true, docLoaded: false })).kind).toBe("LOAD_ERROR");
  });

  it("fully loaded page without results (item page, home page) -> NOT_SEARCH", () => {
    expect(assessSnapshot(snap(fixture("avito-no-serp.html"), { timedOut: true, docLoaded: true })).kind).toBe("NOT_SEARCH");
  });

  it("most cards unreadable -> PARSE_ERROR", () => {
    let n = 0; // the first cards stay whole, so the layout is known; the others lose their link
    const broken = fixture("avito-mobile-search-trimmed.html").replace(/data-marker="item\/link"/g, (m) => (n++ < 3 ? m : 'data-marker="x"'));
    expect(assessSnapshot(snap(broken)).kind).toBe("PARSE_ERROR");
  });

  it("unknown cards keep the page from becoming ready: still UNSUPPORTED_LAYOUT, unless the document was cut off", () => {
    const html = fixture("avito-mobile-unsupported.html").replace(/data-marker="item\/link"/g, 'data-marker="x"');
    expect(assessSnapshot(snap(html, { timedOut: true })).kind).toBe("UNSUPPORTED_LAYOUT");
    expect(assessSnapshot(snap(html, { timedOut: true, docLoaded: false })).kind).toBe("LOAD_ERROR");
  });
});

describe("unreadablePrices — check before a new tracker starts", () => {
  const cards = (...raw: (string | null)[]) =>
    raw.map((priceRaw, i) => ({ externalId: String(i), url: "u", title: "t", priceRaw, price: parseRubPrice(priceRaw), timeRaw: null, position: i + 1 }));
  it.each([
    [["5 000 ₽"]],
    [["Цена не указана"]], // one listing without a price is a correct catalog
    [["Бесплатно", "Цена не указана", "100 ₽"]],
    [["5 000 ₽", "от 500 ₽"]],
  ])("%j is fine", (raw) => expect(unreadablePrices(cards(...raw))).toBeNull());
  it.each([[["35 000 ₽ в месяц"]], [["от 500 ₽", "от 700 ₽", "900 ₽"]], [[null, null, "900 ₽"]]])("%j is refused", (raw) =>
    expect(unreadablePrices(cards(...raw))).toContain("price not readable"));
});

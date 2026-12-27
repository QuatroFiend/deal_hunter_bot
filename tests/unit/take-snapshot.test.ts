import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { samePage } from "../../src/infrastructure/android/chrome-cdp.js";
import { parseCatalogPage } from "../../src/marketplaces/avito/catalog/parser-router.js";
import { analyzeSnapshotHtml } from "../../src/modules/monitoring/take-snapshot.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const MOBILE = fixture("avito-mobile-search-trimmed.html");

describe("parseCatalogPage — trimmed real page from Chrome on Android", () => {
  const res = parseCatalogPage(MOBILE).result;
  if (res.status !== "OK") throw new Error(`expected OK, got ${res.status}`);
  const byId = new Map(res.cards.map((c) => [c.externalId, c]));

  it("reads cards from every items/list block, in page order", () => {
    expect(res.cards.map((c) => c.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(res.cards[0]).toEqual({
      externalId: "8572989949",
      url: "https://www.avito.ru/moskva/telefony/iphone_15_pro_256_gb_sim_esim_8572989949",
      title: "iPhone 15 Pro, 256 ГБ, SIM + eSIM",
      priceRaw: "30 000 ₽",
      price: 30000,
      timeRaw: "1 час назад",
      location: "Москва",
      position: 1,
    });
    expect(byId.get("8627039912")?.position).toBe(8); // first card after the promo widget
    expect(res.warnings).toEqual([]);
  });

  it("skips the promo widget «Новые - за те же деньги» (new-item cards)", () => {
    expect(byId.has("8618479786")).toBe(false);
    expect(byId.has("8618049568")).toBe(false);
  });

  it("url has no query (context=… changes on every load)", () => {
    for (const c of res.cards) expect(c.url).not.toContain("?");
  });
});

describe("parseCatalogPage — cars section (rich cards, no `item` marker)", () => {
  const res = parseCatalogPage(fixture("avito-mobile-cars-trimmed.html")).result;
  if (res.status !== "OK") throw new Error(`expected OK, got ${res.status}`);

  it("reads every card with id, title and price", () => {
    expect(res.warnings).toEqual([]);
    expect(res.cards).toHaveLength(6);
    expect(res.cards[0]).toEqual({
      externalId: "8538120559",
      url: "https://www.avito.ru/kovrov/avtomobili/chevrolet_lacetti_1.4_mt_2006_304_000_km_8538120559",
      title: "Chevrolet Lacetti 1.4 МТ, 2006, 304 000 км",
      priceRaw: "280 000 ₽",
      price: 280000,
      timeRaw: "3 дня назад",
      specifications: "Бензин 1.4 (94 л.с.), механика, передний, седан",
      location: "Ковров",
      position: 1,
    });
    for (const c of res.cards) expect(c.price).toBeGreaterThan(0);
  });
});

describe("parseCatalogPage — degraded pages", () => {
  it("listing links in unknown cards -> UNSUPPORTED_LAYOUT, not EMPTY", () => {
    const html = fixture("avito-mobile-cars-trimmed.html").replace(/item-wrapper\(/g, "future-card(");
    const res = parseCatalogPage(html).result;
    expect(res.status).toBe("UNSUPPORTED_LAYOUT");
    expect(res.warnings[0]).toContain("unknown card layout");
  });

  it("card without link is a warning, not a crash", () => {
    const html = MOBILE.replace(/<a data-marker="item\/link"[^>]*><\/a>/, "");
    const res = parseCatalogPage(html).result;
    expect(res.status).toBe("OK");
    if (res.status !== "OK") return;
    expect(res.cards).toHaveLength(9);
    expect(res.warnings).toEqual(["#1: no item link"]);
  });

  it("no items block -> NO_SERP", () => {
    expect(parseCatalogPage(fixture("avito-firewall.html")).result.status).toBe("NO_SERP");
  });

  it("items block without cards -> EMPTY", () => {
    expect(parseCatalogPage('<div data-marker="items"><div data-marker="items/list"></div></div>').result.status).toBe("EMPTY");
  });
});

describe("analyzeSnapshotHtml", () => {
  it("mobile results page", () => {
    const a = analyzeSnapshotHtml(MOBILE);
    expect(a.pageState).toBe("SERP");
    expect(a.result.status).toBe("OK");
  });
  it("IP check page", () => expect(analyzeSnapshotHtml(fixture("avito-firewall.html")).pageState).toBe("FIREWALL"));
});

describe("samePage", () => {
  const u = "https://www.avito.ru/all/telefony?f=1&s=104";
  it("ignores #hash", () => expect(samePage(`${u}#login`, u)).toBe(true));
  it("different query is another page", () => expect(samePage("https://www.avito.ru/all/telefony?f=2&s=104", u)).toBe(false));
  it("garbage is not a match", () => expect(samePage("", u)).toBe(false));
});

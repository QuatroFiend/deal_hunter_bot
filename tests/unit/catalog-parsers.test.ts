import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { detectCardLayout, detectCatalogLayout } from "../../src/marketplaces/avito/catalog/layout-detector.js";
import { parseCatalogPage } from "../../src/marketplaces/avito/catalog/parser-router.js";
import { CARS, LAPTOPS, SERP, UNKNOWN_GRID, UNKNOWN_RICH, UNSUPPORTED } from "../helpers/monitor-harness.js";

const page = (...cards: string[]) => `<html><body><div data-marker="items"><div data-marker="items/list">${cards.join("\n")}</div></div></body></html>`;
interface CardOpts { price?: string; title?: string; href?: string; extra?: string; date?: string }
const rich = (id: string, o: CardOpts = {}) =>
  `<div data-marker="item-wrapper(${id})"><a data-marker="item/link" href="${o.href ?? `/kovrov/avtomobili/lada_${id}?context=X`}"></a>
   <div data-marker="priceFlexContainerRich"><div data-marker="priceLabelRich"><span>${o.price ?? "280&nbsp;000&nbsp;₽"}</span></div>${o.extra ?? ""}</div>
   <div data-marker="titleLabelRich">${o.title ?? `Lada ${id}`}</div><div data-marker="dateLabelRich">${o.date ?? ""}</div></div>`;
const grid = (id: string, o: CardOpts = {}) =>
  `<div data-marker="item-wrapper(${id})"><div data-marker="item"><a data-marker="item/link" data-marker-id="${id}" href="${o.href ?? `/moskva/telefony/iphone_${id}`}"></a>
   <div data-marker="titleLabelGrid">${o.title ?? `iPhone ${id}`}</div><div data-marker="priceLabelGrid">${o.price ?? "30&nbsp;000&nbsp;₽"}</div>${o.extra ?? ""}</div></div>`;
const cardsOf = (html: string, known?: "GRID" | "RICH" | "UNKNOWN") => {
  const { result, catalog } = parseCatalogPage(html, known);
  if (result.status !== "OK") throw new Error(`${result.status}: ${result.warnings.join("; ")}`);
  return { cards: result.cards, warnings: result.warnings, catalog };
};

describe("layout detection by the markers inside cards", () => {
  const first = (html: string) => {
    const $ = cheerio.load(html);
    return $('[data-marker="items/list"]').children().first();
  };
  it("real pages: phones are GRID, cars are RICH", () => {
    expect(parseCatalogPage(SERP).catalog).toMatchObject({ layout: "GRID", mixed: false, parsers: ["GridCatalogParser"], cardsDetected: 10, validListings: 10, duplicates: 0 });
    expect(parseCatalogPage(CARS).catalog).toMatchObject({ layout: "RICH", mixed: false, parsers: ["RichCatalogParser"], cardsDetected: 6, validListings: 6, duplicates: 0 });
  });
  it("a card needs the full set of one layout, a single marker is not enough", () => {
    expect(detectCardLayout(first(page(rich("1"))))).toBe("RICH");
    expect(detectCardLayout(first(page(grid("1"))))).toBe("GRID");
    expect(detectCardLayout(first(page('<div data-marker="item"><div data-marker="titleLabelRich">x</div></div>')))).toBe("UNKNOWN");
    expect(detectCardLayout(first(page(rich("1", { extra: '<div data-marker="titleLabelGrid">x</div>' }))))).toBe("UNKNOWN"); // both layouts
  });
  it("a marker outside the cards does not count", () => {
    const $ = cheerio.load(page(grid("1")).replace("<body>", '<body><div data-marker="titleLabelRich">x</div><div data-marker="priceLabelRich">1 ₽</div>'));
    expect(detectCatalogLayout($, $('[data-marker="item"]').toArray())).toEqual({ layout: "GRID", mixed: false });
  });
  it.each([["laptops", LAPTOPS, "GRID", 4], ["tablets", UNKNOWN_GRID, "GRID", 2], ["flats", UNKNOWN_RICH, "RICH", 2]] as const)("%s are read by the parser of their layout", (_, html, layout, count) => {
    const { cards, warnings, catalog } = cardsOf(html);
    expect(catalog).toMatchObject({ layout, mixed: false, validListings: count, cardsDetected: count });
    expect(warnings).toEqual([]);
    for (const c of cards) {
      expect(c.title).not.toBe("");
      expect(c.priceRaw).toBeTruthy();
      expect(c.url).toMatch(new RegExp(`^https://www\\.avito\\.ru/.+_${c.externalId}$`));
    }
  });
  it("one listing is a complete catalog", () => {
    expect(cardsOf(page(grid("1"))).cards).toHaveLength(1);
  });
  it("layout does not follow from the category: a car in a GRID card is read", () => {
    expect(cardsOf(page(grid("555", { href: "/kovrov/avtomobili/lada_555" }))).cards[0]).toMatchObject({ externalId: "555", url: "https://www.avito.ru/kovrov/avtomobili/lada_555" });
  });
});

describe("Rich cards", () => {
  it("optional fields are taken when present and simply absent otherwise", () => {
    const { cards } = cardsOf(CARS);
    expect(cards[0]).toMatchObject({ specifications: "Бензин 1.4 (94 л.с.), механика, передний, седан", location: "Ковров", timeRaw: "3 дня назад" });
    expect(cards[4].location).toBe("Московская обл., Орехово-Зуевский г.о., Орехово-Зуево"); // the other location marker
    expect(cards[2].timeRaw).toBeNull(); // empty date label
    const bare = cardsOf(page(rich("7"))).cards[0];
    expect(bare).toEqual({ externalId: "7", url: "https://www.avito.ru/kovrov/avtomobili/lada_7", title: "Lada 7", priceRaw: "280 000 ₽", price: 280000, timeRaw: null, position: 1 });
  });
  it("the price is neither the old price nor the monthly payment", () => {
    const extra = '<div data-marker="oldPrice">350&nbsp;000&nbsp;₽</div><div data-marker="monthlyPaymentContainerRich">от 7&nbsp;248 ₽ в месяц</div>';
    expect(cardsOf(page(rich("7", { extra }))).cards[0].price).toBe(280000);
    // the same without a price of its own: unknown, never the monthly payment
    expect(cardsOf(page(rich("7", { extra, price: "" }))).cards[0].price).toBeNull();
    expect(cardsOf(page(rich("7", { price: "от 7&nbsp;248&nbsp;₽ в месяц" }))).cards[0].price).toBeNull();
    expect(cardsOf(page(rich("7", { price: "350&nbsp;000&nbsp;₽ 280&nbsp;000&nbsp;₽" }))).cards[0].price).toBeNull();
  });
  it("values never come from the neighbour card", () => {
    const { cards, warnings } = cardsOf(page(rich("1"), rich("2", { title: "" }), rich("3", { price: "99&nbsp;000&nbsp;₽" })));
    expect(cards.map((c) => [c.externalId, c.title, c.price, c.position])).toEqual([["1", "Lada 1", 280000, 1], ["3", "Lada 3", 99000, 3]]);
    expect(warnings).toEqual(["#2: no title"]);
  });
  it("a link that belongs to another card, another site or no listing is refused", () => {
    const bad = page(rich("1"), rich("2"), rich("3"), rich("4"), rich("5", { href: "/kovrov/avtomobili/lada_6" }), rich("8", { href: "https://evil.example/lada_8" }), rich("9", { href: "/kovrov/avtomobili" }));
    expect(cardsOf(bad).warnings).toEqual(["#5: ID conflict 5 vs 6", "#6: foreign host evil.example", "#7: no ID"]);
  });
  it("duplicates are removed by id and counted, they are not a problem of the page", () => {
    const { cards, warnings, catalog } = cardsOf(page(rich("1"), rich("1"), rich("1"), rich("2")));
    expect(cards.map((c) => [c.externalId, c.position])).toEqual([["1", 1], ["2", 4]]);
    expect(warnings).toEqual([]);
    expect(catalog).toMatchObject({ cardsDetected: 4, validListings: 2, duplicates: 2 });
  });
});

describe("Grid cards", () => {
  it("the old price next to the current one is ignored", () => {
    expect(cardsOf(page(grid("1", { extra: '<div data-marker="oldPrice">35&nbsp;000&nbsp;₽</div>' }))).cards[0].price).toBe(30000);
  });
});

describe("parser routing", () => {
  it.each([["GRID", SERP], ["RICH", CARS]] as const)("the known layout %s gives the same result as detection", (known, html) => {
    expect(cardsOf(html, known).cards).toEqual(cardsOf(html).cards);
    expect(cardsOf(html, known).catalog.layout).toBe(known);
  });
  it("the known parser no longer fits: the layout is detected again", () => {
    expect(cardsOf(CARS, "GRID")).toMatchObject({ cards: { length: 6 }, catalog: { layout: "RICH", parsers: ["RichCatalogParser"] } });
    expect(cardsOf(SERP, "RICH")).toMatchObject({ cards: { length: 10 }, catalog: { layout: "GRID" } });
  });
  it.each(["UNKNOWN", "GRID", "RICH"] as const)("mixed page (known %s): each clear card by its own parser, unclear ones reported", (known) => {
    const both = rich("4", { extra: '<div data-marker="priceLabelGrid">1&nbsp;₽</div>' });
    const { cards, warnings, catalog } = cardsOf(page(grid("1"), rich("2"), grid("3"), both), known);
    expect(cards.map((c) => [c.externalId, c.price])).toEqual([["1", 30000], ["2", 280000], ["3", 30000]]);
    expect(warnings).toEqual(["#4: markers of both layouts in one card"]);
    expect(catalog).toMatchObject({ layout: "GRID", mixed: true, parsers: ["GridCatalogParser", "RichCatalogParser"] });
  });
  it("mostly unclear cards -> BROKEN, not a partial success", () => {
    const both = (id: string) => rich(id, { extra: '<div data-marker="priceLabelGrid">1&nbsp;₽</div>' });
    expect(parseCatalogPage(page(rich("1"), both("2"), both("3"))).result.status).toBe("BROKEN");
  });
  it.each(["UNKNOWN", "GRID", "RICH"] as const)("unknown markers (known %s) -> UNSUPPORTED_LAYOUT, never EMPTY", (known) => {
    const renamed = CARS.replace(/LabelRich/g, "LabelNext");
    expect(parseCatalogPage(renamed, known)).toMatchObject({ result: { status: "UNSUPPORTED_LAYOUT" }, catalog: { layout: "UNKNOWN" } });
    expect(parseCatalogPage(UNSUPPORTED, known).result.status).toBe("UNSUPPORTED_LAYOUT");
    expect(parseCatalogPage(CARS.replace(/items\/list/g, "items/rows"), known).result.status).toBe("UNSUPPORTED_LAYOUT"); // the list marker is gone too
  });
  it.each(["UNKNOWN", "GRID", "RICH"] as const)("a page without listings (known %s) -> EMPTY", (known) => {
    expect(parseCatalogPage(page(), known)).toMatchObject({ result: { status: "EMPTY" }, catalog: { layout: "UNKNOWN", cardsDetected: 0 } });
  });
});

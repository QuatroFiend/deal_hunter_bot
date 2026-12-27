import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { advance, CARS, harness, SERP, tracker, URL_A, URL_B, URL_CARS, withNewCar, withNewListing, type Harness } from "../helpers/monitor-harness.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/** Phones and cars in one monitor: real monitor, parsers and schema, a fake Chrome with local pages. No Avito, no Telegram. */
let prisma: PrismaClient | null = null;
let skipReason = "";
beforeAll(async () => {
  const db = await openTestDatabase("_category");
  prisma = db.prisma;
  skipReason = db.reason;
}, 120_000);
afterAll(async () => {
  await prisma?.$disconnect();
});

const EMPTY = '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>';
const URL_PHONES_2 = "https://www.avito.ru/all/telefony/mobilnye_telefony/apple/iphone_16?presentationType=serp&s=104";
const carTracker = (db: PrismaClient, status = "VALIDATING") =>
  db.tracker.create({ data: { key: "CAR", name: "Lacetti", searchUrl: URL_CARS, maxPrice: 300_000, status, createdAt: new Date("2026-12-21T10:01:00Z") } });
const get = (id: string) => prisma!.tracker.findUniqueOrThrow({ where: { id } });
const texts = (...hs: Harness[]) => hs.flatMap((h) => [...h.sent.map((s) => s.text), ...h.notified.map((n) => n.text)]);

describe("phones and cars together (local fixtures, test PostgreSQL)", () => {
  beforeEach(async (ctx) => {
    if (!prisma) return ctx.skip(skipReason);
    await clearTestDatabase(prisma);
  });

  async function start(cfg = {}) {
    const db = prisma!;
    const a = await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
    const car = await carTracker(db);
    const h = harness(db, undefined, undefined, cfg);
    h.chrome.pages.set(URL_A, SERP);
    h.chrome.pages.set(URL_CARS, CARS);
    await h.monitor.tick();
    return { a, car, h };
  }

  it("both start: baseline, category and layout are stored, the user sees the category and never the layout", async () => {
    const { a, car, h } = await start();
    expect(await get(a.id)).toMatchObject({ status: "ACTIVE", category: "PHONES", catalogLayout: "GRID" });
    expect(await get(car.id)).toMatchObject({ status: "ACTIVE", category: "CARS", catalogLayout: "RICH" });
    expect(await prisma!.trackerMatch.count({ where: { trackerId: car.id, baselineFlag: true } })).toBe(6);
    const started = h.notified.map((m) => m.text);
    expect(started[0]).toContain("Категория: Телефоны");
    expect(started[1]).toContain("Категория: Автомобили");
    expect(started[1]).toContain("Объявлений при запуске: 6");
    expect(started[1]).toContain("Лимит: 300 000 ₽");
    // validation without a known layout, the next cycle with the stored one
    expect(h.chrome.knownLayouts).toEqual(["UNKNOWN", "UNKNOWN", "GRID", "RICH"]);
    for (const line of ["[TRACKER] Category detected: CARS", "[PARSER] Catalog layout detected: RICH", "[PARSER] Selected parser: RichCatalogParser", "[PARSER] Cards detected: 6", "[PARSER] Valid listings: 6", "[PARSER] Duplicates removed: 0", "[MONITOR] New listings: 0"]) {
      expect(h.logs.some((l) => l.includes(line)), line).toBe(true);
    }
    expect(h.logs.some((l) => /\[PARSER\] Parse duration: \d+\.\dms/.test(l))).toBe(true);
  });

  it("new listings of both categories are alerted once, also after a restart", async () => {
    const { a, car, h } = await start();
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    h.chrome.pages.set(URL_CARS, withNewCar(CARS, "9100000002"));
    await advance(h, 120);
    expect(h.sent.map((s) => s.url)).toEqual([expect.stringContaining("9100000001"), expect.stringContaining("9100000002")]);
    expect(h.sent[1].text).toContain("280 000 ₽ / лимит 300 000 ₽");
    await advance(h, 120);
    const restarted = harness(prisma!, h.chrome, h.clock);
    await advance(restarted, 120);
    expect(h.sent).toHaveLength(2);
    expect(restarted.sent).toHaveLength(0);
    expect(restarted.chrome.knownLayouts.slice(-2)).toEqual(["GRID", "RICH"]); // read back from the database
    expect(await get(a.id)).toMatchObject({ category: "PHONES", catalogLayout: "GRID" });
    expect(await get(car.id)).toMatchObject({ category: "CARS", catalogLayout: "RICH" });
    expect(texts(h, restarted).join("\n")).not.toMatch(/grid|rich|разметк|unknown/i);
  });

  it("two phone trackers and a car tracker in three slots, one page at a time", async () => {
    const db = prisma!;
    await tracker(db, "B", URL_PHONES_2, new Date("2026-12-21T10:02:00Z"));
    const h = harness(db, undefined, undefined, { slotCount: 3 });
    await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
    await carTracker(db);
    for (const [u, p] of [[URL_A, SERP], [URL_PHONES_2, SERP], [URL_CARS, CARS]]) h.chrome.pages.set(u, p);
    await h.monitor.tick();
    await advance(h, 120);
    expect((await db.tracker.findMany({ orderBy: { slot: "asc" } })).map((t) => [t.slot, t.status, t.category])).toEqual([[1, "ACTIVE", "PHONES"], [2, "ACTIVE", "CARS"], [3, "ACTIVE", "PHONES"]]);
    expect(h.chrome.loads.slice(-3).map((l) => l.slot)).toEqual([1, 2, 3]);
    expect(h.chrome.maxInflight).toBe(1);
    expect(h.sent).toHaveLength(0);
  });

  it("trackers from before the migration: fields are filled on the next good page, no alerts, history kept", async () => {
    const { a, car, h } = await start();
    await prisma!.tracker.updateMany({ data: { category: "UNKNOWN", catalogLayout: "UNKNOWN" } }); // as the migration leaves them
    const before = await prisma!.trackerMatch.findMany({ orderBy: { id: "asc" } });
    const baseline = (await get(a.id)).baselineAt;

    h.chrome.pages.set(URL_CARS, new Error("tab closed")); // a failed cycle fills nothing
    await advance(h, 120);
    expect(await get(a.id)).toMatchObject({ category: "PHONES", catalogLayout: "GRID", baselineAt: baseline });
    expect(await get(car.id)).toMatchObject({ category: "UNKNOWN", catalogLayout: "UNKNOWN" });

    h.chrome.pages.set(URL_CARS, CARS);
    await advance(h, 120);
    expect(await get(car.id)).toMatchObject({ category: "CARS", catalogLayout: "RICH", errorCount: 0 });
    expect(await prisma!.trackerMatch.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(h.sent).toHaveLength(0);
  });

  it("an old tracker of another category goes on as before", async () => {
    const db = prisma!;
    const b = await tracker(db, "B", URL_B, new Date("2026-12-21T10:00:00Z")); // laptops
    await db.tracker.update({ where: { id: b.id }, data: { status: "ACTIVE", baselineAt: new Date("2026-12-20T10:00:00Z") } });
    const h = harness(db);
    h.chrome.pages.set(URL_B, SERP);
    await h.monitor.tick();
    expect(await get(b.id)).toMatchObject({ status: "ACTIVE", category: "LAPTOPS", catalogLayout: "GRID" }); // created before laptops had a name
  });

  it("the page switches to the other layout: the parser follows, history stays, known listings are not alerted again", async () => {
    const { car, h } = await start();
    const asGrid = CARS.replace(/(title|price)LabelRich/g, "$1LabelGrid").replace(/dateLabelRich/g, "sortTimeGrid");
    h.chrome.pages.set(URL_CARS, asGrid);
    await advance(h, 120);
    expect(await get(car.id)).toMatchObject({ status: "ACTIVE", catalogLayout: "GRID", category: "CARS", errorCount: 0 });
    expect(h.logs.some((l) => l.includes("Catalog layout detected: GRID (was RICH)"))).toBe(true);
    expect(await prisma!.trackerMatch.count({ where: { trackerId: car.id } })).toBe(6);
    expect(h.sent).toHaveLength(0);
    h.chrome.pages.set(URL_CARS, withNewCar(asGrid, "9100000003"));
    await advance(h, 120);
    expect(h.sent.map((s) => s.url)).toEqual([expect.stringContaining("9100000003")]);
  });

  it("unreadable cards are an error of the cycle, an empty list is not; the layout and history survive both", async () => {
    const { car, h } = await start();
    h.chrome.pages.set(URL_CARS, CARS.replace(/LabelRich/g, "LabelNext"));
    await advance(h, 120);
    expect(await get(car.id)).toMatchObject({ status: "ACTIVE", errorCount: 1, catalogLayout: "RICH" });
    expect(h.logs.some((l) => l.includes("unknown card layout"))).toBe(true);
    h.chrome.pages.set(URL_CARS, EMPTY);
    await advance(h, 120);
    expect(await get(car.id)).toMatchObject({ status: "ACTIVE", errorCount: 0, catalogLayout: "RICH" });
    h.chrome.pages.set(URL_CARS, CARS);
    await advance(h, 120);
    expect(h.sent).toHaveLength(0);

    h.chrome.pages.set(URL_CARS, CARS.replace(/LabelRich/g, "LabelNext"));
    for (let i = 0; i < 3; i++) await advance(h, 120);
    expect((await get(car.id)).status).toBe("ERROR");
    expect(texts(h).join("\n")).not.toMatch(/grid|rich|разметк|unknown/i);
  });

  it("a new car link: empty results -> DRAFT, unreadable cards -> ERROR, no baseline in either case", async () => {
    const db = prisma!;
    const car = await carTracker(db);
    const h = harness(db);
    h.chrome.pages.set(URL_CARS, EMPTY);
    await h.monitor.tick();
    expect(await get(car.id)).toMatchObject({ status: "DRAFT", baselineAt: null });
    h.chrome.pages.set(URL_CARS, CARS.replace(/LabelRich/g, "LabelNext"));
    await db.tracker.update({ where: { id: car.id }, data: { status: "VALIDATING" } });
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect(await get(car.id)).toMatchObject({ status: "ERROR", baselineAt: null, catalogLayout: "UNKNOWN" });
    expect(h.notified).toHaveLength(2);
    expect(texts(h).join("\n")).not.toMatch(/grid|rich|разметк|unknown/i);
  });
});

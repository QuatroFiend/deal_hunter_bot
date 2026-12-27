import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { advance, FIREWALL, harness, LAPTOPS, SERP, tracker, UNKNOWN_GRID, UNKNOWN_RICH, UNSUPPORTED, URL_A, type Harness } from "../helpers/monitor-harness.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/** Any category whose cards are read is monitored: real monitor, parsers and schema, a fake Chrome with local pages. */
let prisma: PrismaClient | null = null;
let skipReason = "";
beforeAll(async () => {
  const db = await openTestDatabase("_universal");
  prisma = db.prisma;
  skipReason = db.reason;
}, 120_000);
afterAll(async () => {
  await prisma?.$disconnect();
});

const q = "?presentationType=serp&s=104";
const URL_LAPTOPS = "https://www.avito.ru/moskva/noutbuki" + q;
const URL_TABLETS = "https://www.avito.ru/kazan/planshety_i_elektronnye_knigi/planshety" + q;
const URL_FLATS = "https://www.avito.ru/tula/kvartiry" + q;
const EMPTY = '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>';
const UNSUPPORTED_TEXT = "❌ Не удалось распознать формат этого каталога Avito. Попробуйте отправить другую ссылку на поиск.";
const withoutTitlesAfterFirst = (html: string) => {
  let n = 0;
  return html.replace(/(titleLabelGrid">)[^<]+/g, (all, tag) => (n++ === 0 ? all : tag));
};
const get = (id: string) => prisma!.tracker.findUniqueOrThrow({ where: { id } });
const texts = (h: Harness) => [...h.sent.map((s) => s.text), ...h.notified.map((n) => n.text)].join("\n");

describe("monitoring does not depend on the category (local fixtures, test PostgreSQL)", () => {
  beforeEach(async (ctx) => {
    if (!prisma) return ctx.skip(skipReason);
    await clearTestDatabase(prisma);
  });

  async function open(url: string, html: string) {
    const t = await tracker(prisma!, "T", url, new Date("2026-12-21T10:00:00Z"));
    await prisma!.tracker.update({ where: { id: t.id }, data: { maxPrice: 10_000_000 } });
    const h = harness(prisma!);
    h.chrome.pages.set(url, html);
    await h.monitor.tick();
    return { t, h };
  }

  it.each([
    ["LAPTOPS", "GRID", "noutbuki", URL_LAPTOPS, LAPTOPS, 4, "9000000101"],
    ["UNKNOWN", "GRID", "planshety_i_elektronnye_knigi", URL_TABLETS, UNKNOWN_GRID, 2, "9000000201"],
    ["UNKNOWN", "RICH", "kvartiry", URL_FLATS, UNKNOWN_RICH, 2, "9000000301"],
  ])("%s with %s cards (%s): starts, listings are saved, a new one is alerted once, also after a restart", async (category, layout, segment, url, html, count, firstId) => {
    const { t, h } = await open(url, html);
    expect(await get(t.id)).toMatchObject({ status: "ACTIVE", category, catalogLayout: layout, searchUrl: url, lastError: null });
    expect(await prisma!.listing.count()).toBe(count);
    expect(await prisma!.trackerMatch.count({ where: { trackerId: t.id, baselineFlag: true } })).toBe(count);
    expect(h.sent).toHaveLength(0);
    expect(h.notified[0].text).toContain("Трекер успешно запущен");
    expect(h.notified[0].text.includes("Категория: Ноутбуки")).toBe(category === "LAPTOPS");
    expect(h.logs.some((l) => l.includes(`Category detected: ${category} (link segment: ${segment})`))).toBe(true);

    h.chrome.pages.set(url, html.replaceAll(firstId, "9100000009"));
    await advance(h, 120);
    await advance(h, 120);
    const restarted = harness(prisma!, h.chrome, h.clock);
    await advance(restarted, 120);
    expect(h.sent.map((s) => s.url)).toEqual([expect.stringContaining("9100000009")]);
    expect(restarted.sent).toHaveLength(0);
    expect(await prisma!.listing.count()).toBe(count + 1);
    expect(texts(h)).not.toMatch(/grid|rich|разметк|unknown/i);
  });

  it("unsupported cards: the agreed message, no monitoring, nothing saved; another link starts the tracker", async () => {
    const { t, h } = await open(URL_FLATS, UNSUPPORTED);
    expect(await get(t.id)).toMatchObject({ status: "ERROR", lastError: "UNSUPPORTED_LAYOUT", baselineAt: null, catalogLayout: "UNKNOWN" });
    expect(h.notified.map((n) => n.text)).toEqual([expect.stringContaining(UNSUPPORTED_TEXT)]);
    expect(await prisma!.listing.count()).toBe(0);
    await advance(h, 120);
    expect(h.chrome.loads).toHaveLength(1);

    await prisma!.tracker.update({ where: { id: t.id }, data: { searchUrl: URL_LAPTOPS, status: "VALIDATING" } });
    h.chrome.pages.set(URL_LAPTOPS, LAPTOPS);
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect(await get(t.id)).toMatchObject({ status: "ACTIVE", catalogLayout: "GRID", lastError: null });
  });

  it.each([
    ["empty catalog", EMPTY, "DRAFT", "EMPTY", "нет объявлений"],
    ["most cards of a known layout unreadable", withoutTitlesAfterFirst(LAPTOPS), "ERROR", "PARSE_ERROR", "объявления не читаются"],
    ["prices in another format", UNKNOWN_RICH.replace(/&nbsp;₽/g, "&nbsp;₽ в&nbsp;месяц"), "ERROR", "PARSE_ERROR", "не удалось прочитать цену"],
  ])("%s is told apart from an unsupported layout", async (_name, html, status, lastError, text) => {
    const { t, h } = await open(URL_FLATS, html);
    expect(await get(t.id)).toMatchObject({ status, lastError, baselineAt: null });
    expect(h.notified.map((n) => n.text)).toEqual([expect.stringContaining(text)]);
    expect(texts(h)).not.toContain("Не удалось распознать формат");
    expect(await prisma!.listing.count()).toBe(0);
  });

  it("the page does not open: a load error after the usual second try", async () => {
    const t = await tracker(prisma!, "T", URL_FLATS, new Date("2026-12-21T10:00:00Z"));
    const h = harness(prisma!);
    h.chrome.pages.set(URL_FLATS, new Error("net::ERR_FAILED"));
    await h.monitor.tick();
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect(await get(t.id)).toMatchObject({ status: "ERROR", baselineAt: null });
    expect(texts(h)).toContain("страница не загрузилась");
    expect(texts(h)).not.toContain("Не удалось распознать формат");
  });

  it("access restricted: everything waits, the link stays queued, no page is loaded until the check is passed", async () => {
    const { t, h } = await open(URL_FLATS, FIREWALL);
    expect(h.monitor.state).toBe("BLOCKED");
    expect(await get(t.id)).toMatchObject({ status: "VALIDATING", baselineAt: null });
    const loads = h.chrome.loads.length;
    await h.monitor.tick();
    expect(h.chrome.loads).toHaveLength(loads);
    expect(texts(h)).not.toContain("Не удалось распознать формат");
    h.monitor.stop();
  });

  it("a refused catalog does not disturb a running tracker", async () => {
    const db = prisma!;
    const a = await tracker(db, "A", URL_A, new Date("2026-12-21T09:00:00Z"));
    const h = harness(db);
    h.chrome.pages.set(URL_A, SERP);
    await h.monitor.tick();
    const before = await db.trackerMatch.findMany({ orderBy: { id: "asc" } });
    const b = await tracker(db, "B", URL_FLATS, new Date("2026-12-21T10:00:00Z"));
    h.chrome.pages.set(URL_FLATS, UNSUPPORTED);
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect((await get(b.id)).status).toBe("ERROR");
    await advance(h, 120);
    expect(await get(a.id)).toMatchObject({ status: "ACTIVE", errorCount: 0, category: "PHONES", catalogLayout: "GRID" });
    expect(await db.trackerMatch.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(h.sent).toHaveLength(0);
  });
});

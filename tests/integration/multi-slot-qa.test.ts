import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { DevtoolsUnavailableError } from "../../src/infrastructure/android/chrome-cdp.js";
import { formatPreliminaryAlert } from "../../src/modules/notifications/alert-format.js";
import { STALE_PAGE_MIN_CARDS } from "../../src/modules/monitoring/snapshot-store.js";
import { advance, fixture, FIREWALL, FixtureChrome, harness, SERP, tracker, twoActive, URL_A, URL_B, withNewListing } from "../helpers/monitor-harness.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/**
 * Intermediate QA of the multi-tab pilot on controlled data: local fixtures, fake clock,
 * separate test database (<db>_test_qa). Stop / restart, independence, duplicates, time zones.
 */
let prisma: PrismaClient | null = null;
let skipReason = "";

beforeAll(async () => {
  const db = await openTestDatabase("_qa");
  prisma = db.prisma;
  skipReason = db.reason;
}, 120_000);
afterAll(async () => {
  await prisma?.$disconnect();
});

/** every listing id on the page replaced: what a page looks like after hours without checks */
const allNew = (html: string, prefix: string) => html.replace(/(\D)(8[4-6]\d{8})(\D)/g, (_, a, id, b) => `${a}${prefix}${id.slice(prefix.length)}${b}`);
const alertsOf = (h: { sent: { url?: string }[] }) => h.sent.filter((s) => s.url).map((s) => s.url!.match(/(\d+)$/)?.[1]);

beforeEach(async (ctx) => {
  if (!prisma) return ctx.skip(skipReason);
  await clearTestDatabase(prisma);
});

describe("QA: stop and restart", () => {
  it("stop() ends the loop; nothing is loaded afterwards", async () => {
    const db = prisma!;
    await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
    const h = harness(db);
    h.chrome.pages.set(URL_A, SERP);
    const running = h.monitor.run(); // real loop (waits with real timers between steps)
    await new Promise((r) => setTimeout(r, 1_500));
    const loads = h.chrome.loads.length;
    expect(loads).toBeGreaterThan(0);
    h.monitor.stop();
    await expect(Promise.race([running.then(() => "stopped"), new Promise((r) => setTimeout(() => r("hang"), 3_000))])).resolves.toBe("stopped");
    await new Promise((r) => setTimeout(r, 300));
    expect(h.chrome.loads.length).toBe(loads);
  });

  it("stop in the middle of a cycle: slot 2 is not loaded; after the restart both slots are checked, no alerts lost or doubled", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9100000002"));
    const origLoad = h.chrome.load.bind(h.chrome);
    h.chrome.load = async (slot, url) => {
      const s = await origLoad(slot, url);
      if (slot === 1) h.monitor.stop(); // Ctrl+C while slot 1 is being processed
      return s;
    };
    const before = h.chrome.loads.length;
    await advance(h, 120);
    expect(h.chrome.loads.slice(before).map((l) => l.slot)).toEqual([1]);
    expect(alertsOf(h)).toEqual(["9100000001"]); // the page that was read is finished

    const r = harness(db, new FixtureChrome(h.clock), h.clock);
    r.chrome.pages = h.chrome.pages;
    await r.monitor.restoreSchedule();
    await r.monitor.tick(); // slot 2 is overdue -> the cycle starts at once
    expect(r.chrome.loads.map((l) => l.slot)).toEqual([1, 2]);
    expect(alertsOf(r)).toEqual(["9100000002"]);
  });

  it("a quick restart does not reload the pages before the cycle is due", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.clock.now += 30_000; // restarted 30 s after the last cycle
    const r = harness(db, new FixtureChrome(h.clock), h.clock);
    r.chrome.pages = h.chrome.pages;
    await r.monitor.restoreSchedule();
    const wait = await r.monitor.tick();
    expect(r.chrome.loads).toEqual([]);
    expect(wait).toBeGreaterThanOrEqual(80_000);
    expect(wait).toBeLessThanOrEqual(90_000);
    await advance(r, 90);
    expect(r.chrome.loads.map((l) => l.slot)).toEqual([1, 2]);
  });

  it("restart after hours off: each tracker refreshes its baseline silently, then alerts only fresh listings", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    h.clock.now += 6 * 3600_000;
    h.chrome.pages.set(URL_A, allNew(SERP, "95"));
    h.chrome.pages.set(URL_B, allNew(SERP, "96"));
    const r = harness(db, new FixtureChrome(h.clock), h.clock);
    r.chrome.pages = h.chrome.pages;
    await r.monitor.restoreSchedule();
    await r.monitor.tick();
    expect(STALE_PAGE_MIN_CARDS).toBeLessThanOrEqual(10);
    expect(alertsOf(r)).toEqual([]);
    expect(r.sent.filter((s) => s.text.includes("давно не проверялся"))).toHaveLength(2);
    expect(await db.trackerMatch.count({ where: { trackerId: a.id } })).toBe(20);
    expect(await db.trackerMatch.count({ where: { trackerId: b.id } })).toBe(20);

    h.chrome.pages.set(URL_A, allNew(SERP, "95").replaceAll("9572989949", "9700000001"));
    await advance(r, 120);
    expect(alertsOf(r)).toEqual(["9700000001"]);
  });

  it("Chrome not up yet after an emulator restart: no tracker is blamed; the next cycle goes on as usual", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, new DevtoolsUnavailableError("DevTools on tcp:9222 does not answer (fetch failed)"));
    h.chrome.pages.set(URL_B, new DevtoolsUnavailableError("DevTools on tcp:9222 does not answer (fetch failed)"));
    await advance(h, 120); // 2 browser problems, below the stop limit of 3
    expect(h.monitor.state).toBe("RUNNING");
    for (const id of [a.id, b.id]) expect((await db.tracker.findUniqueOrThrow({ where: { id } })).errorCount).toBe(0);
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    h.chrome.pages.set(URL_B, SERP);
    await advance(h, 120);
    expect(alertsOf(h)).toEqual(["9100000001"]);
  });

  it("Chrome gone for good: everything stops after 3 failed loads, trackers stay ACTIVE for /resume", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    const gone = new DevtoolsUnavailableError("DevTools on tcp:9222 does not answer (fetch failed)");
    h.chrome.pages.set(URL_A, gone);
    h.chrome.pages.set(URL_B, gone);
    await advance(h, 120);
    await advance(h, 120);
    expect(h.monitor.state).toBe("BLOCKED");
    expect(h.sent.at(-1)?.text).toContain("Мониторинг остановлен");
    for (const id of [a.id, b.id]) expect((await db.tracker.findUniqueOrThrow({ where: { id } })).status).toBe("ACTIVE");
  });

  it("pause stops both slots; resume checks at once", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.monitor.pause();
    const before = h.chrome.loads.length;
    await advance(h, 120);
    await advance(h, 120);
    expect(h.chrome.loads.length).toBe(before);
    h.monitor.resume();
    await h.monitor.tick();
    expect(h.chrome.loads.slice(before).map((l) => l.slot)).toEqual([1, 2]);
  });

  it("IP check: everything waits, the check passes by itself, both slots go on", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.chrome.pages.set(URL_A, FIREWALL);
    h.chrome.current = FIREWALL;
    await advance(h, 120);
    expect(h.monitor.state).toBe("BLOCKED");
    h.chrome.current = SERP; // passed in Chrome on the emulator
    h.chrome.pages.set(URL_A, SERP);
    for (let i = 0; i < 20 && h.monitor.state === "BLOCKED"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(h.monitor.state).toBe("RUNNING");
    expect(h.sent.at(-1)?.text).toContain("Проверка пройдена");
    const before = h.chrome.loads.length;
    await h.monitor.tick();
    expect(h.chrome.loads.slice(before).map((l) => l.slot)).toEqual([1, 2]);
  });
});

describe("QA: two trackers are independent", () => {
  it("different limits: the same new listing alerts the tracker whose limit it fits only", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    await db.tracker.update({ where: { id: b.id }, data: { maxPrice: 20_000 } }); // the new card costs 30 000
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9100000001"));
    await advance(h, 120);
    expect(alertsOf(h)).toEqual(["9100000001"]);
    expect(h.sent[0].text).toContain("Трекер: A");
    const m = await db.trackerMatch.findMany({ where: { baselineFlag: false }, select: { trackerId: true, processingStatus: true } });
    expect(m.sort((x, y) => (x.trackerId === a.id ? -1 : 1))).toEqual([
      { trackerId: a.id, processingStatus: "ALERTED" },
      { trackerId: b.id, processingStatus: "PRICE_ABOVE_LIMIT" },
    ]);
  });

  it("a new link for A re-validates A only; B keeps its baseline and its alerts", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    const URL_A2 = "https://www.avito.ru/moskva/telefony/iphone_16?presentationType=serp&s=104";
    await db.tracker.update({ where: { id: a.id }, data: { searchUrl: URL_A2, baselineAt: null, status: "VALIDATING" } }); // what "✏️ Другая ссылка" does
    h.chrome.pages.set(URL_A2, allNew(SERP, "98"));
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9100000002"));
    h.monitor.trackersChanged();
    await h.monitor.tick();
    await advance(h, 120);
    const ra = await db.tracker.findUniqueOrThrow({ where: { id: a.id } });
    expect([ra.status, ra.slot]).toEqual(["ACTIVE", 1]);
    expect(alertsOf(h)).toEqual(["9100000002"]); // A's new page is a baseline, B alerts as usual
    expect(await db.trackerMatch.count({ where: { trackerId: b.id, baselineFlag: true } })).toBe(10);
  });

  it("A paused: B keeps its 120 s cycle, A's tab is not touched", async () => {
    const db = prisma!;
    const { a, h } = await twoActive(db);
    await db.tracker.update({ where: { id: a.id }, data: { status: "PAUSED" } });
    const before = h.chrome.loads.length;
    for (let i = 0; i < 3; i++) await advance(h, 120);
    expect(h.chrome.loads.slice(before)).toEqual([
      { slot: 2, url: URL_B },
      { slot: 2, url: URL_B },
      { slot: 2, url: URL_B },
    ]);
  });

  it("A's parser failure and B's alert in the same cycle; A's history is unchanged", async () => {
    const db = prisma!;
    const { a, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, SERP.replace(/data-marker="item\/link"/g, 'data-marker="x"'));
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9100000002"));
    await advance(h, 120);
    expect(alertsOf(h)).toEqual(["9100000002"]);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: a.id } })).errorCount).toBe(1);
    expect(await db.trackerMatch.count({ where: { trackerId: a.id } })).toBe(10);
  });
});

describe("QA: no duplicate alerts", () => {
  it("a known listing that moved, changed its price, vanished and came back is never alerted", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const moved = SERP.replace(/30\s000\s₽/, "25 000 ₽"); // price change of a known card
    h.chrome.pages.set(URL_A, moved);
    await advance(h, 120);
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001")); // 8572989949 gone, a new one in its place
    await advance(h, 120);
    h.chrome.pages.set(URL_A, SERP); // 8572989949 back
    await advance(h, 120);
    expect(alertsOf(h)).toEqual(["9100000001"]);
  });

  it("a failed Telegram send is marked SEND_UNKNOWN and not repeated in the next cycles", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    let fail = true;
    const orig = h.monitor["notifier"].send;
    h.monitor["notifier"].send = async (text: string, url?: string) => {
      if (url && fail) throw new Error("ETIMEDOUT");
      return orig(text, url);
    };
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    await advance(h, 120);
    fail = false;
    await advance(h, 120);
    await advance(h, 120);
    expect(alertsOf(h)).toEqual([]);
    expect(await db.trackerMatch.count({ where: { processingStatus: "SEND_UNKNOWN" } })).toBe(1);
  });

  it("two monitors on one database by mistake: a new listing is still alerted once", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const second = harness(db, new FixtureChrome(h.clock), h.clock);
    second.chrome.pages = h.chrome.pages;
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    await Promise.all([h.monitor.runPass("cycle"), second.monitor.runPass("cycle")]);
    expect(alertsOf(h).length + alertsOf(second).length).toBe(1);
  });

  it("every alert in the database has exactly one match row per tracker and listing", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    for (let i = 1; i <= 5; i++) {
      h.chrome.pages.set(URL_A, withNewListing(SERP, `91000000${10 + i}`));
      h.chrome.pages.set(URL_B, withNewListing(SERP, `91000000${10 + i}`));
      await advance(h, 120);
      await advance(h, 120); // same page twice
    }
    expect(alertsOf(h)).toHaveLength(10); // 5 per tracker
    const dup = await db.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM (SELECT tracker_id, listing_id FROM tracker_matches GROUP BY 1, 2 HAVING count(*) > 1) d`,
    );
    expect(Number(dup[0].n)).toBe(0);
  });
});

describe("QA: slot tab on about:blank between checks", () => {
  it("each read tab is parked right after its page is processed, one after another", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    expect(h.chrome.parked).toEqual([1, 2, 1, 2]); // validation pass + first cycle
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    await advance(h, 120);
    expect(h.chrome.parked).toEqual([1, 2, 1, 2, 1, 2]);
    expect(alertsOf(h)).toEqual(["9100000001"]); // alerts are sent from the snapshot, parking changes nothing
    expect(h.chrome.maxInflight).toBe(1);
  });

  it("the IP check page stays open for the user; a tab that failed to load is not parked", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.chrome.parked = [];
    h.chrome.pages.set(URL_A, new Error("CDP connection closed"));
    await advance(h, 120);
    expect(h.chrome.parked).toEqual([2]);
    h.chrome.pages.set(URL_A, FIREWALL);
    h.chrome.current = FIREWALL;
    await advance(h, 120);
    expect(h.monitor.state).toBe("BLOCKED");
    expect(h.chrome.parked).toEqual([2]);
    h.monitor.stop();
  });

  it("MONITOR_PARK_TABS=0: tabs are left as they are", async () => {
    const db = prisma!;
    await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
    const h = harness(db, undefined, undefined, { parkTabs: false });
    h.chrome.pages.set(URL_A, SERP);
    await h.monitor.tick();
    expect(h.chrome.loads.length).toBe(2);
    expect(h.chrome.parked).toEqual([]);
  });
});

describe("QA: time zones", () => {
  const at = new Date("2026-12-21T19:14:04Z");
  const alert = (tz: string, d = at) =>
    formatPreliminaryAlert({ title: "t", url: "u", price: 1, maxPrice: 2, level: "STANDARD", d: 50, trackerName: "x", detectedAt: d }, tz);

  it("the alert shows the time in DISPLAY_TZ (the PC's zone by default) and in Moscow", () => {
    expect(alert("Europe/Moscow")).toContain("Обнаружено: 22:14:04 МСК");
    expect(alert("Europe/Berlin")).toContain("Обнаружено: 20:14:04 (МСК 22:14:04)");
    expect(alert("UTC")).toContain("Обнаружено: 19:14:04 (МСК 22:14:04)");
  });

  it("summer time is handled (Berlin +2 in July, Moscow stays +3)", () => {
    const july = new Date("2026-07-01T10:00:00Z");
    expect(alert("Europe/Berlin", july)).toContain("12:00:00 (МСК 13:00:00)");
    expect(alert("Europe/Moscow", july)).toContain("13:00:00");
  });

  it("check and detection times are stored as exact instants (timestamptz), whatever the zone", async () => {
    const db = prisma!;
    const { a, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    await advance(h, 120);
    const ra = await db.tracker.findUniqueOrThrow({ where: { id: a.id } });
    expect(ra.lastCheckAt!.getTime()).toBeGreaterThan(h.clock.now - 15_000);
    expect(ra.lastCheckAt!.getTime()).toBeLessThanOrEqual(h.clock.now);
    const m = await db.trackerMatch.findFirstOrThrow({ where: { processingStatus: "ALERTED" } });
    expect(m.firstSeenAt.getTime()).toBe(ra.lastCheckAt!.getTime()); // same instant, round trip without zone shifts
    const tz = await db.$queryRawUnsafe<{ tz: string }[]>(`SELECT current_setting('TimeZone') AS tz`);
    expect(tz[0].tz).toBeTruthy(); // server zone does not matter for timestamptz
  });

  it("/status times use DISPLAY_TZ too", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const berlin = harness(db, h.chrome, h.clock, { displayTz: "Europe/Berlin" });
    // last check was at 12:00:00Z -> 13:00:00 in Berlin, 15:00:00 in Moscow
    expect(await berlin.monitor.statusText()).toMatch(/Слот 1: «A» ACTIVE, проверка 13:00:\d\d/);
    expect(await h.monitor.statusText()).toMatch(/Слот 1: «A» ACTIVE, проверка 15:00:\d\d/);
  });
});

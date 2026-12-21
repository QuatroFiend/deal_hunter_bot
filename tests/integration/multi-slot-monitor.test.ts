import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import type { BotMessage } from "../../src/modules/bot/tracker-messages.js";
import { DEFAULT_MONITOR_CONFIG, MultiSlotMonitor, type MonitorConfig } from "../../src/modules/monitoring/multi-slot-monitor.js";
import type { SlotBrowser } from "../../src/modules/monitoring/slot-browser.js";
import { analyzeSnapshotHtml, type Snapshot } from "../../src/modules/monitoring/take-snapshot.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/**
 * Multi-tab pilot on local fixtures: the real monitor, real parser and the real PostgreSQL schema
 * (separate test database), with a fake Chrome that serves fixture pages per slot. No Avito, no Telegram.
 */
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const SERP = fixture("avito-mobile-search-trimmed.html");
const FIREWALL = fixture("avito-firewall.html");
const URL_A = "https://www.avito.ru/moskva/telefony/iphone?presentationType=serp&s=104";
const URL_B = "https://www.avito.ru/moskva/noutbuki/macbook?presentationType=serp&s=104";
const URL_C = "https://www.avito.ru/moskva/planshety/ipad?presentationType=serp&s=104";
/** the same page with one listing replaced by a new one (id and link), first position */
const withNewListing = (html: string, newId: string) => html.replaceAll("8572989949", newId);

class FixtureChrome implements SlotBrowser {
  pages = new Map<string, string | Error>();
  loads: { slot: number; url: string }[] = [];
  inflight = 0;
  maxInflight = 0;
  slotOfUrl = new Map<string, Set<number>>();

  async load(slot: number, url: string): Promise<Snapshot> {
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      await new Promise((r) => setTimeout(r, 5)); // a page load takes time: overlaps would show up
      this.loads.push({ slot, url });
      const page = this.pages.get(url);
      if (page instanceof Error) throw page;
      if (page === undefined) throw new Error(`no fixture for ${url}`);
      return snapshotOf(url, page, slot);
    } finally {
      this.inflight--;
    }
  }
  async readCurrent(): Promise<Snapshot | null> {
    return null;
  }
  tabs() {
    return { 1: "tab-1", 2: "tab-2" };
  }
}

const snapshotOf = (url: string, html: string, slot: number): Snapshot => ({
  capturedAt: new Date(),
  tabId: `tab-${slot}`,
  pageUrl: url,
  html,
  ...analyzeSnapshotHtml(html),
  timings: { findTabMs: 0, readyMs: 0, readMs: 0 },
  timedOut: false,
  docLoaded: true,
});

let prisma: PrismaClient | null = null;
let skipReason = "";

beforeAll(async () => {
  const db = await openTestDatabase();
  prisma = db.prisma;
  skipReason = db.reason;
}, 120_000);
afterAll(async () => {
  await prisma?.$disconnect();
});

interface Harness {
  monitor: MultiSlotMonitor;
  chrome: FixtureChrome;
  sent: { text: string; url?: string }[];
  notified: BotMessage[];
  clock: { now: number };
  logs: string[];
}

function harness(db: PrismaClient, chrome = new FixtureChrome(), clock = { now: 1_000_000 }, cfg: Partial<MonitorConfig> = {}): Harness {
  const sent: Harness["sent"] = [];
  const notified: BotMessage[] = [];
  const logs: string[] = [];
  const monitor = new MultiSlotMonitor({
    prisma: db,
    browser: chrome,
    notifier: {
      send: async (text, url) => void sent.push({ text, url }),
      notify: async (m) => void notified.push(m),
    },
    config: { ...DEFAULT_MONITOR_CONFIG, autoPassWaitMs: 0, displayTz: "Europe/Moscow", ...cfg },
    log: (...a) => void logs.push(a.join(" ")),
    now: () => clock.now,
    sleep: async (ms) => void (clock.now += ms), // fake time: the gap between loads passes instantly
  });
  return { monitor, chrome, sent, notified, clock, logs };
}

const tracker = (db: PrismaClient, key: string, searchUrl: string, createdAt: Date) =>
  db.tracker.create({ data: { key, name: key, searchUrl, maxPrice: 35_000, status: "VALIDATING", createdAt } });

/** two trackers validated and ACTIVE in slots 1 and 2 */
async function twoActive(db: PrismaClient) {
  const a = await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
  const b = await tracker(db, "B", URL_B, new Date("2026-12-21T10:01:00Z"));
  const h = harness(db);
  h.chrome.pages.set(URL_A, SERP);
  h.chrome.pages.set(URL_B, SERP); // same listings on both pages: baselines must still be separate
  await h.monitor.tick();
  return { a, b, h };
}

const advance = async (h: Harness, sec: number) => {
  h.clock.now += sec * 1000;
  return h.monitor.tick();
};

describe("multi-tab monitoring pilot (local fixtures, test PostgreSQL)", () => {
  beforeEach(async (ctx) => {
    if (!prisma) return ctx.skip(skipReason);
    await clearTestDatabase(prisma);
  });

  it("two trackers get their own slots, baselines and ACTIVE status, without alerts", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    const [ra, rb] = await Promise.all([db.tracker.findUniqueOrThrow({ where: { id: a.id } }), db.tracker.findUniqueOrThrow({ where: { id: b.id } })]);
    expect([ra.slot, rb.slot]).toEqual([1, 2]);
    expect([ra.status, rb.status]).toEqual(["ACTIVE", "ACTIVE"]);
    expect(ra.baselineAt).not.toBeNull();
    expect(ra.lastCheckAt).not.toBeNull();
    // each tracker has its own 10 baseline rows for the same 10 listings
    expect(await db.trackerMatch.count({ where: { trackerId: a.id, baselineFlag: true } })).toBe(10);
    expect(await db.trackerMatch.count({ where: { trackerId: b.id, baselineFlag: true } })).toBe(10);
    expect(await db.listing.count()).toBe(10);
    // each slot opened only its own link; validation pass, then the first full cycle
    expect(h.chrome.loads).toEqual([
      { slot: 1, url: URL_A },
      { slot: 2, url: URL_B },
      { slot: 1, url: URL_A },
      { slot: 2, url: URL_B },
    ]);
    expect(h.notified.map((m) => m.text).filter((t) => t.includes("Трекер успешно запущен"))).toHaveLength(2);
    expect(h.sent).toHaveLength(0);
    expect(h.chrome.maxInflight).toBe(1);
  });

  it("a full cycle runs every 120 s, slot after slot", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const before = h.chrome.loads.length;
    expect(await advance(h, 60)).toBeLessThanOrEqual(60_000); // half way: nothing loaded
    expect(h.chrome.loads.length).toBe(before);
    await advance(h, 60);
    expect(h.chrome.loads.slice(before)).toEqual([
      { slot: 1, url: URL_A },
      { slot: 2, url: URL_B },
    ]);
    expect(h.monitor.stats.cycles).toBe(2);
  });

  it("a new listing alerts only its own tracker, exactly once", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, withNewListing(SERP, "9100000001"));
    await advance(h, 120);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].text).toContain("A"); // tracker name in the alert
    expect(h.sent[0].url).toContain("9100000001");
    const m = await db.trackerMatch.findMany({ where: { processingStatus: "ALERTED" }, include: { listing: true } });
    expect(m.map((x) => [x.trackerId, x.listing.externalListingId])).toEqual([[a.id, "9100000001"]]);
    expect(await db.trackerMatch.count({ where: { trackerId: b.id } })).toBe(10); // B's history untouched

    // the same page again (and after a restart of the monitor): no second alert
    await advance(h, 120);
    const restarted = harness(db, h.chrome, h.clock);
    await advance(restarted, 120);
    expect(h.sent.length + restarted.sent.length).toBe(1);

    // the same new listing appears on B's page later: B alerts it for itself (per-tracker dedup)
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9100000001"));
    await advance(restarted, 120);
    expect(restarted.sent).toHaveLength(1);
    expect(await db.trackerMatch.count({ where: { processingStatus: "ALERTED" } })).toBe(2);
  });

  it("a broken tab of one tracker does not stop the other; after 3 failures only that tracker goes to ERROR", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, new Error("CDP connection closed"));
    await advance(h, 120);
    await advance(h, 120);
    h.chrome.pages.set(URL_B, withNewListing(SERP, "9200000002"));
    await advance(h, 120);

    const [ra, rb] = await Promise.all([db.tracker.findUniqueOrThrow({ where: { id: a.id } }), db.tracker.findUniqueOrThrow({ where: { id: b.id } })]);
    expect(ra.status).toBe("ERROR");
    expect(ra.lastError).toContain("CDP connection closed");
    expect(ra.slot).toBe(1); // keeps its slot for "Проверить снова"
    expect(rb.status).toBe("ACTIVE");
    expect(rb.errorCount).toBe(0);
    expect(h.monitor.state).toBe("RUNNING");
    expect(h.sent.map((s) => s.url)).toEqual([expect.stringContaining("9200000002")]); // B alerted in the same cycle
    expect(h.notified.some((m) => m.text.includes("A") && /3 раза подряд/.test(m.text))).toBe(true);

    // next cycle: only B is opened
    const before = h.chrome.loads.length;
    await advance(h, 120);
    expect(h.chrome.loads.slice(before)).toEqual([{ slot: 2, url: URL_B }]);
  });

  it("a bad page (not a results page) of one tracker is isolated too, and the count survives a restart", async () => {
    const db = prisma!;
    const { a, b, h } = await twoActive(db);
    h.chrome.pages.set(URL_A, fixture("avito-no-serp.html"));
    await advance(h, 120);
    await advance(h, 120);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: a.id } })).errorCount).toBe(2);

    const restarted = harness(db, h.chrome, h.clock);
    await advance(restarted, 120);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("ERROR");
    expect((await db.tracker.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("ACTIVE");
  });

  it("an exception inside one tracker's check does not skip the next slot", async () => {
    const db = prisma!;
    const { a, h } = await twoActive(db);
    const orig = db.tracker.findUnique.bind(db.tracker);
    (db.tracker as { findUnique: unknown }).findUnique = (args: { where: { id: string } }) => {
      if (args.where.id === a.id) return Promise.reject(new Error("db hiccup"));
      return orig(args as never);
    };
    try {
      h.chrome.pages.set(URL_B, withNewListing(SERP, "9300000003"));
      await advance(h, 120);
    } finally {
      (db.tracker as { findUnique: unknown }).findUnique = orig;
    }
    expect(h.logs.some((l) => l.includes("slot 1: check failed: db hiccup"))).toBe(true);
    expect(h.sent.map((s) => s.url)).toEqual([expect.stringContaining("9300000003")]);
  });

  it("passes never overlap: a second pass started meanwhile is skipped", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const [p1, p2] = await Promise.all([h.monitor.runPass("cycle"), h.monitor.runPass("cycle")]);
    expect([p1.skipped, p2.skipped].sort()).toEqual([false, true]);
    expect(h.chrome.maxInflight).toBe(1);
  });

  it("a third tracker waits for a free slot and takes it when another tracker is deleted", async () => {
    const db = prisma!;
    const { b, h } = await twoActive(db);
    const c = await tracker(db, "C", URL_C, new Date("2026-12-21T10:02:00Z"));
    h.chrome.pages.set(URL_C, SERP);
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect((await db.tracker.findUniqueOrThrow({ where: { id: c.id } })).slot).toBeNull();
    expect(h.sent.filter((s) => s.text.includes("слота мониторинга заняты"))).toHaveLength(1);
    expect(h.chrome.loads.some((l) => l.url === URL_C)).toBe(false);

    await db.tracker.update({ where: { id: b.id }, data: { status: "DELETED" } });
    h.monitor.trackersChanged();
    await h.monitor.tick();
    const rc = await db.tracker.findUniqueOrThrow({ where: { id: c.id } });
    expect([rc.slot, rc.status]).toEqual([2, "ACTIVE"]);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: b.id } })).slot).toBeNull();
    expect(h.chrome.loads.at(-1)).toEqual({ slot: 2, url: URL_C });
  });

  it("a paused tracker keeps its slot until another tracker needs it", async () => {
    const db = prisma!;
    const { a, h } = await twoActive(db);
    await db.tracker.update({ where: { id: a.id }, data: { status: "PAUSED" } });
    await advance(h, 120);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: a.id } })).slot).toBe(1);
    const c = await tracker(db, "C", URL_C, new Date("2026-12-21T10:02:00Z"));
    h.chrome.pages.set(URL_C, SERP);
    h.monitor.trackersChanged();
    await h.monitor.tick();
    expect((await db.tracker.findUniqueOrThrow({ where: { id: c.id } })).slot).toBe(1);
    expect((await db.tracker.findUniqueOrThrow({ where: { id: a.id } })).slot).toBeNull();
  });

  it("the IP check page stops both slots (one Chrome, one IP)", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    h.chrome.pages.set(URL_A, FIREWALL);
    const before = h.chrome.loads.length;
    await advance(h, 120);
    expect(h.monitor.state).toBe("BLOCKED");
    expect(h.chrome.loads.slice(before)).toEqual([{ slot: 1, url: URL_A }]); // slot 2 not loaded
    expect(h.sent.at(-1)?.text).toContain("Avito просит проверку");
    h.monitor.stop();
  });

  it("/status shows both slots", async () => {
    const db = prisma!;
    const { h } = await twoActive(db);
    const s = await h.monitor.statusText();
    expect(s).toMatch(/Слот 1: «A» ACTIVE/);
    expect(s).toMatch(/Слот 2: «B» ACTIVE/);
    expect(s).toContain("полный цикл каждые 120 с");
  });
});

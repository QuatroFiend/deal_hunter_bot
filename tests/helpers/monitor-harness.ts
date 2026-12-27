import { readFileSync } from "node:fs";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import type { CatalogLayout } from "../../src/marketplaces/avito/catalog/layout-detector.js";
import type { BotMessage } from "../../src/modules/bot/tracker-messages.js";
import { DEFAULT_MONITOR_CONFIG, MultiSlotMonitor, type MonitorConfig } from "../../src/modules/monitoring/multi-slot-monitor.js";
import type { SlotBrowser } from "../../src/modules/monitoring/slot-browser.js";
import { analyzeSnapshotHtml, type Snapshot } from "../../src/modules/monitoring/take-snapshot.js";

/** Fake Chrome with one tab per slot serving local fixture pages, and a monitor wired to it (fake clock, no Telegram). */
export const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
export const SERP = fixture("avito-mobile-search-trimmed.html");
export const CARS = fixture("avito-mobile-cars-trimmed.html");
export const LAPTOPS = fixture("avito-mobile-laptops-grid.html");
export const UNKNOWN_GRID = fixture("avito-mobile-unknown-grid.html");
export const UNKNOWN_RICH = fixture("avito-mobile-unknown-rich.html");
export const UNSUPPORTED = fixture("avito-mobile-unsupported.html");
export const FIREWALL = fixture("avito-firewall.html");
export const URL_A = "https://www.avito.ru/moskva/telefony/iphone?presentationType=serp&s=104";
export const URL_B = "https://www.avito.ru/moskva/noutbuki/macbook?presentationType=serp&s=104";
export const URL_C = "https://www.avito.ru/moskva/planshety/ipad?presentationType=serp&s=104";
export const URL_CARS = "https://www.avito.ru/vladimirskaya_oblast/avtomobili/chevrolet/lacetti-ASgB?presentationType=serp&s=104";
/** the same page with one listing replaced by a new one (id and link), first position */
export const withNewListing = (html: string, newId: string) => html.replaceAll("8572989949", newId);
export const withNewCar = (html: string, newId: string) => html.replaceAll("8538120559", newId);

export class FixtureChrome implements SlotBrowser {
  pages = new Map<string, string | Error>();
  loads: { slot: number; url: string }[] = [];
  /** layout the monitor passed with each load */
  knownLayouts: (CatalogLayout | undefined)[] = [];
  inflight = 0;
  maxInflight = 0;
  /** what readCurrent sees (the IP check scenario); null = nothing */
  current: string | null = null;
  constructor(readonly clock?: { now: number }) {}

  async load(slot: number, url: string, knownLayout?: CatalogLayout): Promise<Snapshot> {
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      await new Promise((r) => setTimeout(r, 5)); // a page load takes time: overlaps would show up
      this.loads.push({ slot, url });
      this.knownLayouts.push(knownLayout);
      const page = this.pages.get(url);
      if (page instanceof Error) throw page;
      if (page === undefined) throw new Error(`no fixture for ${url}`);
      return snapshotOf(url, page, slot, this.clock, knownLayout);
    } finally {
      this.inflight--;
    }
  }
  /** slots parked on about:blank, in order */
  parked: number[] = [];
  async park(slot: number): Promise<void> {
    this.parked.push(slot);
  }
  async readCurrent(slot: number): Promise<Snapshot | null> {
    await new Promise((r) => setTimeout(r, 5)); // real delay: the watch loop must not spin on microtasks
    return this.current === null ? null : snapshotOf("https://www.avito.ru/x?s=104", this.current, slot, this.clock);
  }
  tabs() {
    return { 1: "tab-1", 2: "tab-2" };
  }
}

export const snapshotOf = (url: string, html: string, slot: number, clock?: { now: number }, knownLayout?: CatalogLayout): Snapshot => ({
  capturedAt: clock ? new Date(clock.now) : new Date(),
  tabId: `tab-${slot}`,
  pageUrl: url,
  html,
  ...analyzeSnapshotHtml(html, knownLayout),
  timings: { findTabMs: 0, readyMs: 0, readMs: 0 },
  timedOut: false,
  docLoaded: true,
});

export interface Harness {
  monitor: MultiSlotMonitor;
  chrome: FixtureChrome;
  sent: { text: string; url?: string }[];
  notified: BotMessage[];
  clock: { now: number };
  logs: string[];
}

export function harness(db: PrismaClient, chrome?: FixtureChrome, clock = { now: Date.parse("2026-12-21T12:00:00Z") }, cfg: Partial<MonitorConfig> = {}): Harness {
  chrome ??= new FixtureChrome(clock);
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

export const tracker = (db: PrismaClient, key: string, searchUrl: string, createdAt: Date) =>
  db.tracker.create({ data: { key, name: key, searchUrl, maxPrice: 35_000, status: "VALIDATING", createdAt } });

/** two trackers validated and ACTIVE in slots 1 and 2 */
export async function twoActive(db: PrismaClient) {
  const a = await tracker(db, "A", URL_A, new Date("2026-12-21T10:00:00Z"));
  const b = await tracker(db, "B", URL_B, new Date("2026-12-21T10:01:00Z"));
  const h = harness(db);
  h.chrome.pages.set(URL_A, SERP);
  h.chrome.pages.set(URL_B, SERP); // same listings on both pages: baselines must still be separate
  await h.monitor.tick();
  return { a, b, h };
}

export const advance = async (h: Harness, sec: number) => {
  h.clock.now += sec * 1000;
  return h.monitor.tick();
};

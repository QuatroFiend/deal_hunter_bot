import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePage, listPages } from "../../src/infrastructure/android/chrome-cdp.js";
import { assessSnapshot } from "../../src/modules/monitoring/assess-snapshot.js";
import { CdpSlotBrowser } from "../../src/modules/monitoring/slot-browser.js";

/**
 * Two search slots = two tabs of ONE Chrome, driven over CDP the same way as Chrome on Android
 * (adb forward). Local fixture pages only.
 */
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const PAGES: Record<string, string> = {
  "/search/iphone": fixture("avito-mobile-search-trimmed.html"),
  "/search/empty": '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>',
  "/firewall": fixture("avito-firewall.html"),
};
const CDP_PORT = 9341;

let server: Server;
let browser: Browser | null = null;
let base = "";
let launchError = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = PAGES[new URL(req.url!, "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const channel of [undefined, "chrome", "msedge"]) {
    try {
      browser = await chromium.launch({ channel, args: [`--remote-debugging-port=${CDP_PORT}`] });
      break;
    } catch (e) {
      launchError = (e as Error).message.split("\n")[0];
    }
  }
  if (browser) await (await browser.newPage()).goto("about:blank");
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

const asAvito = <T extends { pageUrl: string }>(s: T) => ({ ...s, pageUrl: s.pageUrl.replace(/^http:\/\/127\.0\.0\.1:\d+/, "https://www.avito.ru") });

describe("two search slots in one Chrome", () => {
  it("each slot works in its own tab and leaves the other slot's page alone", async (ctx) => {
    if (!browser) return ctx.skip(`Chromium not available: ${launchError}`);
    const slots = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
    const urlA = `${base}/search/iphone?presentationType=serp&s=104&tracker=a`;
    const urlB = `${base}/search/empty?presentationType=serp&s=104&tracker=b`;

    const a = await slots.load(1, urlA);
    const b = await slots.load(2, urlB);
    expect(assessSnapshot(asAvito(a)).kind).toBe("OK");
    expect(assessSnapshot(asAvito(b)).kind).toBe("EMPTY");
    const tabs = slots.tabs();
    expect(tabs[1]).toBeTruthy();
    expect(tabs[2]).toBeTruthy();
    expect(tabs[1]).not.toBe(tabs[2]);

    // both pages are still open, each in its own tab
    const pages = await listPages(CDP_PORT);
    expect(pages.find((p) => p.id === tabs[1])?.url).toBe(urlA);
    expect(pages.find((p) => p.id === tabs[2])?.url).toBe(urlB);

    // the next cycle reuses the same tabs, no new ones
    const again = await slots.load(1, urlA);
    expect(again.tabId).toBe(tabs[1]);
    expect((await listPages(CDP_PORT)).length).toBe(pages.length);
  }, 60_000);

  it("a closed slot tab is replaced by another tab; the other slot keeps its own", async (ctx) => {
    if (!browser) return ctx.skip();
    const slots = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
    const urlA = `${base}/search/iphone?s=104&tracker=a2`;
    const urlB = `${base}/search/iphone?s=104&tracker=b2`;
    await slots.load(1, urlA);
    await slots.load(2, urlB);
    const { 1: tabA, 2: tabB } = slots.tabs();

    await closePage(CDP_PORT, tabA);
    await new Promise((r) => setTimeout(r, 300));
    const fresh = await slots.load(1, urlA);
    expect(fresh.tabId).not.toBe(tabA);
    expect(fresh.tabId).not.toBe(tabB);
    expect(assessSnapshot(asAvito(fresh)).kind).toBe("OK");
    expect((await slots.load(2, urlB)).tabId).toBe(tabB);
  }, 60_000);

  it("park(): the slot tab goes to about:blank, the next load opens the link in the same tab", async (ctx) => {
    if (!browser) return ctx.skip();
    const slots = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
    const urlA = `${base}/search/iphone?s=104&tracker=p1`;
    const urlB = `${base}/search/empty?s=104&tracker=p2`;
    await slots.load(1, urlA);
    await slots.load(2, urlB);
    await slots.park(1);
    const { 1: tabA, 2: tabB } = slots.tabs();
    let pages = await listPages(CDP_PORT);
    expect(["about:blank", ""]).toContain(pages.find((p) => p.id === tabA)?.url); // DevTools lists a fresh about:blank as ""
    expect(pages.find((p) => p.id === tabB)?.url).toBe(urlB); // the other slot is untouched
    await slots.park(2);
    const again = await slots.load(1, urlA);
    expect(again.tabId).toBe(tabA);
    expect(assessSnapshot(asAvito(again)).kind).toBe("OK");
    pages = await listPages(CDP_PORT);
    expect(["about:blank", ""]).toContain(pages.find((p) => p.id === tabB)?.url);
    // after a restart a parked tab is taken again, no new tabs
    const restarted = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
    const n = pages.length;
    await restarted.load(1, urlA);
    await restarted.load(2, urlB);
    expect((await listPages(CDP_PORT)).length).toBe(n);
  }, 60_000);

  it("reads the IP check page in the slot's tab without loading anything", async (ctx) => {
    if (!browser) return ctx.skip();
    const slots = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
    await slots.load(1, `${base}/firewall`);
    const snap = await slots.readCurrent(1, 2_000);
    expect(snap && assessSnapshot(asAvito(snap)).kind).toBe("FIREWALL");
  }, 60_000);
});

describe("Chrome DevTools not answering", () => {
  it("waitForDevtools gives up on a closed port; load() calls recover() once and reports the outage", async () => {
    const { waitForDevtools, DevtoolsUnavailableError } = await import("../../src/infrastructure/android/chrome-cdp.js");
    expect(await waitForDevtools(1, 1_000)).toBe(false);
    let recovered = 0;
    const slots = new CdpSlotBrowser({ cdpPort: 1, recover: async () => void recovered++ });
    await expect(slots.load(1, "https://www.avito.ru/x")).rejects.toBeInstanceOf(DevtoolsUnavailableError);
    expect(recovered).toBe(1);
  }, 30_000);
});

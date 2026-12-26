import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPages } from "../../src/infrastructure/android/chrome-cdp.js";
import { assessSnapshot } from "../../src/modules/monitoring/assess-snapshot.js";
import { takeSnapshot } from "../../src/modules/monitoring/take-snapshot.js";

/**
 * The browser adapter (CDP over /json + WebSocket, the same protocol Chrome on Android speaks through
 * adb forward) against desktop Chromium and local test pages: one tab is navigated to dynamic links
 * the way the monitor does it for trackers from the database.
 */
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const PAGES: Record<string, string> = {
  "/search/iphone": fixture("avito-mobile-search-trimmed.html"),
  "/search/cars": fixture("avito-mobile-cars-trimmed.html"),
  "/search/empty": '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>',
  "/firewall": fixture("avito-firewall.html"),
  "/item_123456789": fixture("avito-no-serp.html"),
};
const CDP_PORT = 9339;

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
  // Playwright's own Chromium if downloaded, else installed Chrome / Edge (only raw CDP is used)
  for (const channel of [undefined, "chrome", "msedge"]) {
    try {
      browser = await chromium.launch({ channel, args: [`--remote-debugging-port=${CDP_PORT}`] });
      break;
    } catch (e) {
      launchError = (e as Error).message.split("\n")[0];
    }
  }
  if (browser) await (await browser.newPage()).goto(`${base}/search/iphone?start=1`);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

/** the adapter sees a 127.0.0.1 page; the host check is about Avito, so assess as if it were www.avito.ru */
const asAvito = <T extends { pageUrl: string }>(s: T) => ({ ...s, pageUrl: s.pageUrl.replace(/^http:\/\/127\.0\.0\.1:\d+/, "https://www.avito.ru") });

describe("browser adapter on local test pages", () => {
  it("navigates the existing tab to a tracker link and reads the results", async (ctx) => {
    if (!browser) return ctx.skip(`Chromium not available: ${launchError}`);
    const url = `${base}/search/iphone?presentationType=serp&s=104&tracker=a`;
    const snap = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: url, navigate: true, readyTimeoutMs: 10_000 });
    expect(snap.pageUrl).toBe(url);
    expect(snap.timedOut).toBe(false);
    const a = assessSnapshot(asAvito(snap));
    expect(a.kind).toBe("OK");
    if (a.kind === "OK") expect(a.cards).toHaveLength(10);
    expect((await listPages(CDP_PORT)).length).toBe(1); // same tab, no new ones
  }, 30_000);

  it("cars section: the page is ready and its cards are read", async (ctx) => {
    if (!browser) return ctx.skip(`Chromium not available: ${launchError}`);
    const snap = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: `${base}/search/cars`, navigate: true, readyTimeoutMs: 10_000 });
    expect(snap.timedOut).toBe(false);
    const a = assessSnapshot(asAvito(snap));
    expect(a.kind === "OK" && a.cards.length).toBe(6);
  }, 30_000);

  it("second tracker: same tab, another link, empty results", async (ctx) => {
    if (!browser) return ctx.skip();
    const snap = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: `${base}/search/empty?s=104`, navigate: true, readyTimeoutMs: 10_000 });
    expect(assessSnapshot(asAvito(snap)).kind).toBe("EMPTY");
  }, 30_000);

  it("IP check page is recognised right away", async (ctx) => {
    if (!browser) return ctx.skip();
    const snap = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: `${base}/firewall`, navigate: true, readyTimeoutMs: 10_000 });
    expect(snap.timedOut).toBe(false);
    expect(assessSnapshot(asAvito(snap)).kind).toBe("FIREWALL");
    // while blocked the monitor only re-reads the open tab
    const again = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: "https://www.avito.ru/", anyTab: true, readyTimeoutMs: 2_000 });
    expect(assessSnapshot(asAvito(again)).kind).toBe("FIREWALL");
  }, 30_000);

  it("a page that is not a search ends as NOT_SEARCH, not as a slow page", async (ctx) => {
    if (!browser) return ctx.skip();
    const snap = await takeSnapshot({ cdpPort: CDP_PORT, searchUrl: `${base}/item_123456789`, navigate: true, readyTimeoutMs: 3_000 });
    expect(snap.timedOut).toBe(true);
    expect(snap.docLoaded).toBe(true);
    expect(assessSnapshot(asAvito(snap)).kind).toBe("NOT_SEARCH");
  }, 30_000);

  it("unreachable link -> navigation error from the adapter", async (ctx) => {
    if (!browser) return ctx.skip();
    await expect(
      takeSnapshot({ cdpPort: CDP_PORT, searchUrl: "http://127.0.0.1:1/search", navigate: true, readyTimeoutMs: 3_000 }),
    ).rejects.toThrow(/navigation failed/);
  }, 30_000);
});

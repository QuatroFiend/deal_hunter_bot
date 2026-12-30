import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { CdpPage, closePage, listPages, newPage } from "../../src/infrastructure/android/chrome-cdp.js";
import { LISTING_PHOTO_URLS } from "../../src/marketplaces/avito/selectors.js";
import { assessSnapshot } from "../../src/modules/monitoring/assess-snapshot.js";
import { DEFAULT_MONITOR_CONFIG, MultiSlotMonitor } from "../../src/modules/monitoring/multi-slot-monitor.js";
import { CdpSlotBrowser } from "../../src/modules/monitoring/slot-browser.js";
import type { Snapshot } from "../../src/modules/monitoring/take-snapshot.js";
import { CARS, FIREWALL, LAPTOPS, SERP, withNewListing } from "../helpers/monitor-harness.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

/**
 * MONITOR_BLOCK_CATALOG_IMAGES=1 in a real Chrome. The Avito host names are mapped to a local server,
 * so the real URL patterns are checked and nothing goes to Avito.
 */
const CDP_PORT = 9343;
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>';

/** photos in every card, plus the other resources of a catalog page and a photo added by a script a bit later */
const catalog = (html: string, kind: string) => {
  let n = 0;
  return html
    .replace("</head>", '<link rel="stylesheet" href="http://www.avito.st/s/app.css"></head>')
    .replace(/<a [^>]*data-marker="item\/link"/g, (a) => `<img alt="" src="http://${n % 2 ? "c60" : "50"}.img.avito.st/image/1/${kind}${++n}">${a}`)
    .replace("</body>", '<img alt="" src="http://www.avito.st/s/icon.svg"><script src="http://www.avito.st/s/app.js"></script></body>');
};
const APP_JS = `fetch("/data.json").then((r) => r.json()).then((d) => { window.appData = d.ok; });
setTimeout(() => { const i = new Image(); i.src = "http://70.img.avito.st/image/1/late" + location.pathname; document.body.append(i); }, 700);`;

let phones = SERP;
const page = (path: string): [string, string | Buffer] | undefined => {
  if (path.startsWith("/image/")) return ["image/gif", GIF];
  switch (path) {
    case "/s/app.css": return ["text/css", "body{color:rgb(1,2,3)}"];
    case "/s/app.js": return ["text/javascript", APP_JS];
    case "/s/icon.svg": return ["image/svg+xml", SVG];
    case "/data.json": return ["application/json", '{"ok":true}'];
    case "/moskva/telefony/iphone": return ["text/html; charset=utf-8", catalog(phones, "phone")];
    case "/moskva/avtomobili": return ["text/html; charset=utf-8", catalog(CARS, "car")];
    case "/moskva/noutbuki": return ["text/html; charset=utf-8", catalog(LAPTOPS, "laptop")];
    case "/check": return ["text/html; charset=utf-8", FIREWALL.replace("</body>", '<script src="http://www.avito.st/s/app.js"></script></body>')];
    case "/item_1": return ["text/html; charset=utf-8", '<title>item</title><img alt="" src="http://80.img.avito.st/image/1/details">'];
  }
};

let server: Server;
let browser: Browser | null = null;
let requests: string[] = [];
const photos = () => requests.filter((u) => u.includes(".img.avito.st"));
const URLS = {
  phones: "http://www.avito.ru/moskva/telefony/iphone?s=104",
  cars: "http://www.avito.ru/moskva/avtomobili?s=104",
  laptops: "http://www.avito.ru/moskva/noutbuki?s=104",
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url!, "http://x").pathname;
    requests.push(`${req.headers.host}${path}`);
    const body = page(path);
    res.writeHead(body ? 200 : 404, { "content-type": body?.[0] ?? "text/plain", "cache-control": path.startsWith("/image/") ? "max-age=600" : "no-store" });
    res.end(body?.[1] ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  for (const channel of [undefined, "chrome", "msedge"]) {
    try {
      browser = await chromium.launch({
        channel,
        args: [`--remote-debugging-port=${CDP_PORT}`, `--host-resolver-rules=MAP * 127.0.0.1:${port}`],
      });
      break;
    } catch {
      /* next */
    }
  }
  if (browser) await (await browser.newPage()).goto("about:blank");
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

beforeEach((ctx) => {
  requests = [];
  phones = SERP;
  if (!browser) ctx.skip("Chromium not available");
});

const slotBrowser = (block: boolean, log?: (...a: unknown[]) => void) =>
  new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000, blockPhotoUrls: block ? LISTING_PHOTO_URLS : [], log });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inTab = async <T>(id: string, expression: string): Promise<T> => {
  const p = await CdpPage.connect((await listPages(CDP_PORT)).find((t) => t.id === id)!.webSocketDebuggerUrl);
  try {
    return await p.evaluate<T>(expression);
  } finally {
    p.close();
  }
};
const cardsOf = (s: Snapshot) => (s.result.status === "OK" ? s.result.cards : []);

describe("catalog tabs without listing photos", () => {
  it.each(["phones", "cars", "laptops"] as const)("%s: no photo is requested, everything else is, the cards are the same", async (kind) => {
    const control = slotBrowser(false);
    const a = await control.load(1, URLS[kind]);
    await wait(1_200);
    expect(photos().length).toBeGreaterThan(cardsOf(a).length); // every card and the late one
    await control.park(1);

    requests = [];
    const slots = slotBrowser(true);
    const b = await slots.load(1, URLS[kind]);
    await wait(1_200); // the late photo is asked for after the page was read
    expect(photos()).toEqual([]);
    // cached by the control load: not shown from the cache either
    expect(await inTab<number>(b.tabId, `[...document.images].filter((i) => i.src.includes(".img.avito.st") && i.naturalWidth > 0).length`)).toBe(0);
    for (const u of ["www.avito.st/s/app.css", "www.avito.st/s/app.js", "www.avito.st/s/icon.svg", "www.avito.ru/data.json"]) expect(requests).toContain(u);
    expect(await inTab<unknown>(b.tabId, `[window.appData, getComputedStyle(document.body).color]`)).toEqual([true, "rgb(1, 2, 3)"]);

    expect(cardsOf(b).length).toBeGreaterThan(0);
    expect(cardsOf(b)).toEqual(cardsOf(a));
    expect(b.catalog.layout).toBe(kind === "cars" ? "RICH" : "GRID");
    await slots.park(1);
  }, 60_000);

  it("only the slot's tab is restricted, and only until it is parked", async () => {
    const slots = slotBrowser(true);
    const { tabId } = await slots.load(1, URLS.phones);
    expect(slots.photosBlocked()).toEqual([1]);
    const details = await newPage(CDP_PORT, "http://www.avito.ru/item_1");
    await wait(800);
    expect(photos()).toEqual(["80.img.avito.st/image/1/details"]);
    await closePage(CDP_PORT, details.id);

    await slots.park(1);
    expect(slots.photosBlocked()).toEqual([]);
    requests = [];
    const p = await CdpPage.connect((await listPages(CDP_PORT)).find((t) => t.id === tabId)!.webSocketDebuggerUrl);
    await p.send("Page.navigate", { url: "http://www.avito.ru/item_1?again" });
    await wait(800);
    expect(await p.evaluate<number>("document.images[0].naturalWidth")).toBeGreaterThan(0);
    p.close();
  }, 60_000);

  it("the IP check page goes back to normal loading at once", async () => {
    const slots = slotBrowser(true);
    const snap = await slots.load(1, "http://www.avito.ru/check");
    expect(assessSnapshot(snap).kind).toBe("FIREWALL");
    expect(slots.photosBlocked()).toEqual([]);
    await wait(1_200);
    expect(await inTab<number>(snap.tabId, `[...document.images].at(-1).naturalWidth`)).toBeGreaterThan(0);
    // after the check the next catalog load is restricted again
    requests = [];
    await slots.load(1, URLS.phones);
    expect(photos()).toEqual([]);
    await slots.park(1);
  }, 60_000);

  it("applies again after a lost connection, a failed load and a closed tab", async () => {
    const slots = slotBrowser(true);
    await slots.load(1, URLS.phones);
    (slots as unknown as { photoBlocks: Map<number, CdpPage> }).photoBlocks.get(1)!.close();
    await wait(200);
    expect(slots.photosBlocked()).toEqual([]);
    requests = [];
    const { tabId } = await slots.load(1, URLS.phones);
    expect(slots.photosBlocked()).toEqual([1]);
    expect(photos()).toEqual([]);

    await expect(slots.load(1, "bad-scheme://x")).rejects.toThrow(); // failed load: the block is lifted
    expect(slots.photosBlocked()).toEqual([]);
    await newPage(CDP_PORT);
    await closePage(CDP_PORT, tabId);
    await wait(300);
    requests = [];
    const again = await slots.load(1, URLS.cars);
    expect(again.tabId).not.toBe(tabId);
    await wait(1_000);
    expect(photos()).toEqual([]);
    await slots.park(1);
  }, 60_000);

  it("a refused block does not stop the check: the page loads with photos and the log says so", async () => {
    const logs: string[] = [];
    const slots = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000, blockPhotoUrls: [1 as unknown as string], log: (...a) => void logs.push(a.join(" ")) });
    const snap = await slots.load(1, URLS.phones);
    expect(assessSnapshot(snap).kind).toBe("OK");
    expect(logs.join()).toContain("photos not blocked");
    await slots.park(1);
  }, 60_000);
});

describe("monitor with and without photos", () => {
  let prisma: PrismaClient | null = null;
  let reason = "";
  beforeAll(async () => {
    ({ prisma, reason } = await openTestDatabase("_photos"));
  }, 60_000);
  afterAll(async () => void (await prisma?.$disconnect()));

  /** baseline, a cycle with one new listing, one more cycle; returns the alerts */
  async function run(block: boolean) {
    await clearTestDatabase(prisma!);
    phones = SERP;
    await prisma!.tracker.create({ data: { key: "A", name: "A", searchUrl: URLS.phones, maxPrice: 1_000_000, status: "VALIDATING" } });
    const sent: { text: string; url?: string }[] = [];
    const slots = slotBrowser(block);
    const monitor = new MultiSlotMonitor({
      prisma: prisma!,
      browser: slots,
      notifier: { send: async (text, url) => void sent.push({ text, url }), notify: async () => {} },
      config: { ...DEFAULT_MONITOR_CONFIG, gapSec: 0, displayTz: "Europe/Moscow" },
      log: () => {},
      now: () => Date.parse("2026-12-30T12:00:00Z"),
    });
    await monitor.runPass("new");
    requests = [];
    phones = withNewListing(SERP, "9999999999");
    await monitor.runPass("cycle");
    await monitor.runPass("cycle");
    expect(slots.photosBlocked()).toEqual([]); // parked
    return sent.map((s) => ({ ...s, text: s.text.replace(/\d\d:\d\d:\d\d/g, "TIME") }));
  }

  it("the same single alert about the new listing", async (ctx) => {
    if (!prisma) return ctx.skip(reason);
    const withPhotos = await run(false);
    const without = await run(true);
    expect(photos()).toEqual([]);
    expect(without).toHaveLength(1);
    expect(without[0].url).toContain("9999999999");
    expect(without).toEqual(withPhotos);
  }, 60_000);
});

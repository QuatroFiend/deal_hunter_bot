/**
 * Resource check of the multi-tab monitor on controlled data (no Avito, no Telegram):
 * local fixture server, desktop Chrome with 2 slot tabs over CDP, separate test database <db>_test_res.
 * Runs N full cycles back to back (a new listing on each page every 3rd cycle) and prints
 * node memory/CPU, Chrome per-tab metrics, cycle times and database growth.
 *   npm run qa:resources -- 60
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { CdpPage, listPages } from "../../src/infrastructure/android/chrome-cdp.js";
import { DEFAULT_MONITOR_CONFIG, MultiSlotMonitor } from "../../src/modules/monitoring/multi-slot-monitor.js";
import { CdpSlotBrowser, type SlotBrowser } from "../../src/modules/monitoring/slot-browser.js";
import { clearTestDatabase, openTestDatabase } from "../helpers/test-db.js";

const CYCLES = Number(process.argv[2] ?? 60);
const CDP_PORT = 9351;
const SERP = readFileSync(new URL("../fixtures/avito-mobile-search-trimmed.html", import.meta.url), "utf8");
let cycle = 0;
const page = (tracker: string) => {
  const n = Math.floor(cycle / 3); // a new listing every 3rd cycle
  return n === 0 ? SERP : SERP.replaceAll("8572989949", `9${tracker === "a" ? 1 : 2}${String(n).padStart(8, "0")}`);
};
const server = createServer((req, res) => {
  const t = new URL(req.url!, "http://x").searchParams.get("t") ?? "a";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page(t));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let browser;
for (const channel of [undefined, "chrome", "msedge"]) {
  try {
    browser = await chromium.launch({ channel, args: [`--remote-debugging-port=${CDP_PORT}`] });
    break;
  } catch {
    /* next */
  }
}
if (!browser) throw new Error("no Chromium / Chrome / Edge");
await (await browser.newPage()).goto("about:blank");

const db = await openTestDatabase("_res");
if (!db.prisma) throw new Error(db.reason);
const prisma = db.prisma;
await clearTestDatabase(prisma);
for (const t of ["a", "b"]) {
  await prisma.tracker.create({
    data: { key: t, name: t, searchUrl: `${base}/search?t=${t}&presentationType=serp&s=104`, maxPrice: 35_000, status: "VALIDATING" },
  });
}

// the fixture server is 127.0.0.1; the monitor only accepts Avito hosts
const cdp = new CdpSlotBrowser({ cdpPort: CDP_PORT, readyTimeoutMs: 10_000 });
const asAvito: SlotBrowser = {
  load: async (slot, url) => {
    const s = await cdp.load(slot, url);
    return { ...s, pageUrl: s.pageUrl.replace(base, "https://www.avito.ru") };
  },
  readCurrent: (slot, ms) => cdp.readCurrent(slot, ms),
  tabs: () => cdp.tabs(),
};
let alerts = 0;
const monitor = new MultiSlotMonitor({
  prisma,
  browser: asAvito,
  notifier: { send: async (_t, url) => void (url && alerts++), notify: async () => {} },
  config: { ...DEFAULT_MONITOR_CONFIG, gapSec: 0, cycleSec: 0, displayTz: "Europe/Moscow" },
  log: () => {},
});

const mb = (n: number) => Math.round(n / 1048576);
const mem0 = process.memoryUsage();
const cpu0 = process.cpuUsage();
await monitor.runPass("new");
const times: number[] = [];
const heapAt: number[] = [];
for (cycle = 0; cycle < CYCLES; cycle++) {
  const t0 = performance.now();
  await monitor.runPass("cycle");
  times.push(performance.now() - t0);
  if (cycle % 10 === 0) heapAt.push(mb(process.memoryUsage().heapUsed));
}
const cpu = process.cpuUsage(cpu0);
const mem = process.memoryUsage();

const tabMetrics = [];
for (const [slot, id] of Object.entries(cdp.tabs())) {
  const t = (await listPages(CDP_PORT)).find((p) => p.id === id)!;
  const p = await CdpPage.connect(t.webSocketDebuggerUrl);
  await p.send("Performance.enable");
  const { metrics } = await p.send<{ metrics: { name: string; value: number }[] }>("Performance.getMetrics");
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  tabMetrics.push(`slot ${slot}: JS heap ${mb(m.JSHeapUsedSize)} MB, DOM nodes ${m.Nodes}, documents ${m.Documents}`);
  p.close();
}
const rows = await prisma.$queryRawUnsafe<{ rel: string; rows: bigint; bytes: bigint }[]>(
  `SELECT relname AS rel, n_live_tup AS rows, pg_total_relation_size(relid) AS bytes FROM pg_stat_user_tables WHERE relname IN ('trackers','listings','tracker_matches') ORDER BY 1`,
);
const sorted = [...times].sort((a, b) => a - b);
const q = (p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);

console.log(
  [
    `cycles: ${CYCLES} (2 slots each, ${monitor.stats.loads} page loads), alerts: ${alerts} (expected ${2 * Math.floor((CYCLES - 1) / 3)})`,
    `cycle time ms: median ${q(0.5)}, p95 ${q(0.95)}, max ${Math.round(sorted.at(-1)!)}`,
    `node: rss ${mb(mem0.rss)} -> ${mb(mem.rss)} MB, heapUsed every 10 cycles: ${heapAt.join(", ")} MB`,
    `node CPU: ${Math.round((cpu.user + cpu.system) / 1000)} ms total, ${Math.round((cpu.user + cpu.system) / 1000 / monitor.stats.loads)} ms per page load`,
    `chrome tabs: ${(await listPages(CDP_PORT)).length} (slot tabs ${JSON.stringify(cdp.tabs())})`,
    ...tabMetrics,
    ...rows.map((r) => `db ${r.rel}: ${r.rows} rows, ${Math.round(Number(r.bytes) / 1024)} KB`),
  ].join("\n"),
);
await prisma.$disconnect();
await browser.close();
server.close();

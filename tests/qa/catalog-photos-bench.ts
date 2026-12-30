/**
 * Photos on / off in Chrome on the Android emulator (MONITOR_BLOCK_CATALOG_IMAGES), local pages only.
 * Uses the monitor's own code path: CdpSlotBrowser.load() -> park(), in a tab of its own.
 *   npm run qa:photos -- --reps 20 --cache warm      photos already in the browser cache
 *   npm run qa:photos -- --reps 20 --cache cold      every photo is new to the browser
 *   npm run qa:photos -- --reps 3 --cache warm --pss Chrome memory with the page open (no CPU numbers)
 *   --work N   rounds of script work per page (see bench-pages.ts)
 * The monitor must be stopped or paused: both work in the same Chrome and disturb each other. The script refuses
 * to start when the working database (only read) shows a recent check; --monitor-stopped skips that wait.
 * Order inside a repetition alternates: on, off / off, on.
 * Every load is one JSON line in debug/bench-photos-*.jsonl; summarise with catalog-photos-report.ts.
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright";
import { androidEnv } from "../../src/config/env.js";
import { closePage, forwardChromeDevtools, listPages } from "../../src/infrastructure/android/chrome-cdp.js";
import { createPrisma } from "../../src/infrastructure/database.js";
import { assessSnapshot } from "../../src/modules/monitoring/assess-snapshot.js";
import { CdpSlotBrowser } from "../../src/modules/monitoring/slot-browser.js";
import { buildSite, DRAW_PHOTOS, KINDS, type Kind } from "./bench-pages.js";

const { values: arg } = parseArgs({
  options: { reps: { type: "string", default: "20" }, cache: { type: "string", default: "warm" }, work: { type: "string", default: "450" }, pss: { type: "boolean", default: false }, "monitor-stopped": { type: "boolean", default: false }, out: { type: "string" } },
});
const REPS = Number(arg.reps);
const COLD = arg.cache === "cold";
const SETTLE_MS = 1_000;
const WINDOW_MS = 7_000; // CPU and memory are counted over the same time in both modes
const HOST = "10.0.2.2"; // the PC as the emulator sees it
const env = androidEnv();
const run = promisify(execFile);
const adb = async (...a: string[]) => (await run(env.ADB_PATH, ["-s", env.ANDROID_SERIAL, ...a], { maxBuffer: 1 << 26 })).stdout;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
if (!arg["monitor-stopped"]) {
  const prisma = createPrisma();
  const { _max } = await prisma.tracker.aggregate({ _max: { lastCheckAt: true } });
  await prisma.$disconnect();
  const agoSec = (Date.now() - (_max.lastCheckAt?.getTime() ?? 0)) / 1000;
  if (agoSec < Number(process.env.MONITOR_CYCLE_SEC ?? 120) + 60) throw new Error(`the monitor checked a tracker ${Math.round(agoSec)} s ago: stop or pause it first`);
}
mkdirSync("debug", { recursive: true });
const out = arg.out ?? `debug/bench-photos-${arg.pss ? "pss" : arg.cache}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;

// ---------- local site: page + assets on one port, photos on three others (Avito uses many photo hosts) ----------
const drawer = await chromium.launch({ channel: "chrome" });
const photos = (await (await drawer.newPage()).evaluate(`(${DRAW_PHOTOS})({ count: 51, width: 278, height: 371, quality: 0.8 })`)) as string[];
await drawer.close();
const photoBytes = photos.map((s) => Buffer.from(s, "base64"));
console.log(`photo size: avg ${Math.round(photoBytes.reduce((n, b) => n + b.length, 0) / photoBytes.length / 102.4) / 10} KB`);

const site = buildSite(Number(arg.work));
const traffic = { page: 0, photo: 0, photoRequests: 0 };
const reply = (res: ServerResponse, type: string, body: string | Buffer, cache: string) => {
  const b = Buffer.from(body as string);
  res.writeHead(200, { "content-type": type, "content-length": b.length, "cache-control": cache });
  res.end(b);
  return b.length;
};
let loadNo = 0;
const photoPorts: number[] = [];
const main = createServer((req, res) => {
  const u = new URL(req.url!, "http://x");
  const asset = site.assets[u.pathname];
  const kind = u.pathname.slice(1) as Kind;
  if (asset) traffic.page += reply(res, asset[0], asset[1], "max-age=86400");
  else if (KINDS.includes(kind)) {
    const v = COLD ? loadNo : "same";
    const photoUrl = (n: number) => `http://${HOST}:${photoPorts[n % 3]}/image/${KINDS.indexOf(kind) * 17 + n}?v=${process.pid}-${v}`;
    traffic.page += reply(res, "text/html; charset=utf-8", site.html(kind, photoUrl), "no-store");
  } else reply(res, "text/html", "<title>bench</title>", "no-store");
});
const photoServers = [0, 1, 2].map(() =>
  createServer((req, res) => {
    traffic.photoRequests++;
    traffic.photo += reply(res, "image/webp", photoBytes[Number(/\/image\/(\d+)/.exec(req.url!)?.[1] ?? 0)], "max-age=86400");
  }),
);
for (const s of [main, ...photoServers]) await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
const portOf = (s: typeof main) => (s.address() as AddressInfo).port;
photoPorts.push(...photoServers.map(portOf));
const base = `http://${HOST}:${portOf(main)}`;

// ---------- samplers: guest /proc and the qemu process on this PC, twice a second ----------
type Sample = { t: number; cpuMs: number; usedMb: number };
const guest: Sample[] = [];
const qemu: Sample[] = [];
const lines = (cmd: string, args: string[], on: (l: string) => void) => {
  const p = spawn(cmd, args);
  let rest = "";
  p.stdout.on("data", (d) => {
    const parts = (rest + d).split(/\r?\n/);
    rest = parts.pop()!;
    parts.forEach(on);
  });
  return p;
};
let total = 0;
const samplers = [
  lines(env.ADB_PATH, ["-s", env.ANDROID_SERIAL, "shell", "while :; do cat /proc/stat /proc/meminfo; sleep 0.5; done"], (l) => {
    const f = l.trim().split(/\s+/);
    if (f[0] === "cpu") guest.push({ t: Date.now(), cpuMs: (+f[1] + +f[2] + +f[3] + +f[6] + +f[7]) * 10, usedMb: NaN });
    else if (f[0] === "MemTotal:") total = +f[1];
    else if (f[0] === "MemAvailable:" && guest.length) guest.at(-1)!.usedMb = (total - +f[1]) / 1024;
  }),
  lines("powershell", ["-NoProfile", "-Command", "$p=Get-Process qemu-system-x86_64; while($true){$p.Refresh(); [Console]::Out.WriteLine(('{0} {1}' -f [int64]$p.TotalProcessorTime.TotalMilliseconds,$p.WorkingSet64)); Start-Sleep -Milliseconds 500}"], (l) => {
    const [ms, ws] = l.split(" ").map(Number);
    if (ms) qemu.push({ t: Date.now(), cpuMs: ms, usedMb: ws / 1048576 });
  }),
];
/** cumulative CPU at time t, between two samples */
const cpuAt = (s: Sample[], t: number) => {
  const i = s.findIndex((x) => x.t >= t);
  if (i <= 0) return (i === 0 ? s[0] : s.at(-1)!).cpuMs;
  const [a, b] = [s[i - 1], s[i]];
  return a.cpuMs + ((b.cpuMs - a.cpuMs) * (t - a.t)) / (b.t - a.t);
};
const usage = (s: Sample[], t0: number, t1: number, cores: number) => {
  const inside = s.filter((x) => x.t >= t0 && x.t <= t1);
  const steps = inside.slice(1).map((x, i) => (x.cpuMs - inside[i].cpuMs) / (x.t - inside[i].t));
  const mem = inside.map((x) => x.usedMb).filter(Number.isFinite);
  const cpuMs = cpuAt(s, t1) - cpuAt(s, t0);
  return {
    cpuMs: Math.round(cpuMs),
    avgPct: (cpuMs / (t1 - t0) / cores) * 100,
    peakPct: (Math.max(...steps) / cores) * 100,
    memAvgMb: mem.reduce((a, b) => a + b, 0) / mem.length,
    memPeakMb: Math.max(...mem),
  };
};
const [guestCores, hostCores] = [2, (await import("node:os")).cpus().length];

// ---------- own tab ----------
await forwardChromeDevtools(env.ADB_PATH, env.ANDROID_SERIAL, env.ANDROID_CDP_PORT);
await adb("shell", `am start -W -a android.intent.action.VIEW -d "${base}/bench" -p com.android.chrome`);
let tab;
for (let i = 0; i < 40 && !tab; i++) {
  await sleep(250);
  tab = (await listPages(env.ANDROID_CDP_PORT)).find((p) => p.url.startsWith(base));
}
if (!tab) throw new Error("bench tab did not open");
const tabId = tab.id;
const make = (block: boolean) => {
  const b = new CdpSlotBrowser({ cdpPort: env.ANDROID_CDP_PORT, blockPhotoUrls: block ? photoPorts.map((p) => `*://${HOST}:${p}/image/*`) : [], log: console.log });
  (b as unknown as { tabBySlot: Map<number, string> }).tabBySlot.set(1, tabId); // never one of the monitor's tabs
  return b;
};
const browsers = { on: make(false), off: make(true) };

async function chromePssMb() {
  const text = (await adb("shell", "dumpsys meminfo")).split("Total PSS by process")[1].split("Total PSS by OOM adjustment")[0]; // the RSS list comes before
  return [...text.matchAll(/^\s*([\d,]+)K: com\.android\.chrome(?!_zygote)/gm)].reduce((s, m) => s + Number(m[1].replaceAll(",", "")), 0) / 1024;
}

async function one(kind: Kind, mode: "on" | "off", rep: number, record: boolean) {
  if (!(await listPages(env.ANDROID_CDP_PORT)).some((p) => p.id === tabId)) throw new Error("the bench tab is gone (Chrome restarted?)");
  loadNo++;
  await sleep(SETTLE_MS);
  Object.assign(traffic, { page: 0, photo: 0, photoRequests: 0 });
  const t0 = Date.now();
  const snap = await browsers[mode].load(1, `${base}/${kind}`);
  const loadMs = Date.now() - t0;
  let pssMb: number | undefined;
  if (arg.pss) {
    await sleep(2_500);
    pssMb = await chromePssMb();
  }
  await browsers[mode].park(1);
  const cycleMs = Date.now() - t0;
  await sleep(Math.max(0, t0 + WINDOW_MS + 700 - Date.now()));
  const a = assessSnapshot({ ...snap, pageUrl: "https://www.avito.ru/x" });
  const cards = a.kind === "OK" ? a.cards : [];
  const row = {
    kind, mode, rep, cache: arg.cache, loadMs, readyMs: snap.timings.readyMs, cycleMs, pssMb,
    guest: usage(guest, t0, t0 + WINDOW_MS, guestCores), qemu: usage(qemu, t0, t0 + WINDOW_MS, hostCores),
    traffic: { ...traffic }, state: a.kind, layout: snap.catalog.layout, warnings: a.kind === "OK" ? a.warnings.length : null,
    cards: cards.map((c) => [c.externalId, c.price, c.title, c.url].join("|")),
  };
  if (record) appendFileSync(out, JSON.stringify(row) + "\n");
  console.log(
    `${record ? rep : "warmup"} ${kind} photos=${mode} ${a.kind} cards=${cards.length} load=${loadMs}ms guest=${row.guest.cpuMs}ms peak=${row.guest.peakPct.toFixed(0)}% qemu=${row.qemu.cpuMs}ms photos=${traffic.photoRequests}/${Math.round(traffic.photo / 1024)}KB${pssMb ? ` pss=${pssMb.toFixed(0)}MB` : ""}`,
  );
}

const cleanUp = async () => {
  samplers.forEach((p) => p.kill());
  await closePage(env.ANDROID_CDP_PORT, tabId);
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void cleanUp().finally(() => process.exit(1)));
try {
  for (const kind of KINDS) await one(kind, "on", 0, false); // fills the cache, first-run costs
  for (let rep = 1; rep <= REPS; rep++)
    for (const [i, kind] of KINDS.entries()) for (const mode of (rep + i) % 2 ? (["on", "off"] as const) : (["off", "on"] as const)) await one(kind, mode, rep, true);
  console.log(`saved ${out}`);
} finally {
  await cleanUp();
}
process.exit(0);

import { mkdir, writeFile } from "node:fs/promises";
import { _android as android } from "playwright";
import { androidEnv } from "../config/env.js";
import { CdpPage, forwardChromeDevtools, listPages } from "../infrastructure/android/chrome-cdp.js";
import { takeSnapshot, type Snapshot } from "../modules/monitoring/take-snapshot.js";
import { ANDROID_PILOT_TRACKER } from "../pilot/tracker-config.js";

/**
 * One pass: open the search in Chrome on the emulator (am start), take a snapshot over CDP,
 * print the cards and save debug/<time>-android.{html,json,png}.
 *   npm run android:pilot          — snapshot only
 *   npm run android:pilot -- --db  — also store it via snapshot-store (own tracker; first run = baseline)
 */
const env = androidEnv();
const WRITE_DB = process.argv.includes("--db");
const TARGET_URL = ANDROID_PILOT_TRACKER.searchUrl;

async function saveDebug(snap: Snapshot): Promise<string> {
  const stamp = snap.capturedAt.toISOString().replace(/[:.]/g, "-");
  await mkdir("debug", { recursive: true });
  const base = `debug/${stamp}-android`;
  await writeFile(`${base}.html`, snap.html);
  const { html: _html, ...meta } = snap;
  await writeFile(`${base}.json`, JSON.stringify(meta, null, 2));
  return base;
}

async function saveScreenshot(base: string, tabId: string) {
  const tab = (await listPages(env.ANDROID_CDP_PORT)).find((t) => t.id === tabId);
  if (!tab) return;
  const page = await CdpPage.connect(tab.webSocketDebuggerUrl);
  try {
    await writeFile(`${base}.png`, await page.screenshotPng());
  } finally {
    page.close();
  }
}

async function storeInDb(snap: Snapshot) {
  if (snap.result.status !== "OK") return console.log(`[DB] skipped: snapshot status ${snap.result.status}`);
  const { createPrisma } = await import("../infrastructure/database.js");
  const { processSnapshot } = await import("../modules/monitoring/snapshot-store.js");
  const prisma = createPrisma();
  try {
    const t = ANDROID_PILOT_TRACKER;
    let tracker = await prisma.tracker.upsert({
      where: { key: t.key },
      create: { key: t.key, name: t.name, searchUrl: t.searchUrl, maxPrice: t.maxPrice },
      update: {},
    });
    if (tracker.searchUrl !== t.searchUrl || tracker.maxPrice !== t.maxPrice) {
      tracker = await prisma.tracker.update({
        where: { id: tracker.id },
        data: { searchUrl: t.searchUrl, maxPrice: t.maxPrice, name: t.name, baselineAt: null, status: "STARTING" },
      });
      console.log("[DB] tracker config changed -> new baseline");
    }
    const outcome = await processSnapshot(prisma, tracker, snap.result.cards, snap.capturedAt);
    if (outcome.kind === "BASELINE" || outcome.kind === "REBASELINE") return console.log(`[DB] ${outcome.kind} saved ${outcome.saved} ids`);
    console.log(`[DB] new ids: ${outcome.candidates.length}`);
    for (const c of outcome.candidates) {
      const k = c.classification;
      console.log(`  ${k.kind === "ALERT" ? `ALERT ${k.level}` : k.kind} ${c.card.externalId} ${c.card.priceRaw ?? "—"} pos ${c.card.position} ${c.card.title}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  console.log("[ANDROID] Searching for devices...");
  const devices = await android.devices();

  try {
    const device = devices.find((d) => d.serial() === env.ANDROID_SERIAL);
    if (!device) throw new Error(`Target device ${env.ANDROID_SERIAL} not found`);
    console.log("[ANDROID] Device connected");

    await forwardChromeDevtools(env.ADB_PATH, env.ANDROID_SERIAL, env.ANDROID_CDP_PORT);
    console.log(`[CDP] tcp:${env.ANDROID_CDP_PORT} -> chrome_devtools_remote (adb: ${env.ADB_PATH})`);

    console.log("[CHROME] Opening URL via ADB...");
    const started = performance.now();
    const result = await device.shell(`am start -W -a android.intent.action.VIEW -d "${TARGET_URL}" -p com.android.chrome`);
    console.log(result.toString().trim());
    console.log("[CHROME] Command duration:", Math.round(performance.now() - started), "ms");

    const snap = await takeSnapshot({ cdpPort: env.ANDROID_CDP_PORT, searchUrl: TARGET_URL, closeDuplicates: true });
    const base = await saveDebug(snap);
    await saveScreenshot(base, snap.tabId).catch((e) => console.log("[SNAPSHOT] screenshot failed:", (e as Error).message));

    const { result: res, timings } = snap;
    console.log(
      `[SNAPSHOT] state=${snap.pageState} status=${res.status} ` +
        `find=${timings.findTabMs}ms ready=${timings.readyMs}ms read=${timings.readMs}ms html=${Math.round(snap.html.length / 1024)}KB` +
        (snap.timedOut ? " (timed out waiting for cards)" : ""),
    );
    console.log(`[SNAPSHOT] saved ${base}.html/.json/.png`);
    if (res.warnings.length) console.log("[SNAPSHOT] warnings:", res.warnings.join("; "));

    if (snap.pageState === "FIREWALL") {
      console.log("[SNAPSHOT] Avito shows the IP check page: pass it in Chrome on the emulator and run again.");
      process.exitCode = 2;
      return;
    }
    if (res.status === "OK" || res.status === "BROKEN") {
      for (const c of res.cards) {
        console.log(`${String(c.position).padStart(3)}. ${c.externalId}  ${(c.priceRaw ?? "—").padEnd(10)}  ${(c.timeRaw ?? "").padEnd(14)}  ${c.title}`);
      }
      console.log(`[SNAPSHOT] cards: ${res.cards.length}`);
    }
    if (res.status !== "OK") process.exitCode = 2;

    if (WRITE_DB) await storeInDb(snap);
  } finally {
    await Promise.all(devices.map((device) => device.close()));
  }
}

main().catch((error) => {
  console.error("[PILOT] FAIL:", error);
  process.exitCode = 1;
});

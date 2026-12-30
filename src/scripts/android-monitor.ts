import { mkdir, writeFile } from "node:fs/promises";
import { _android as android, type AndroidDevice } from "playwright";
import { androidEnv, blockCatalogImages, botEnv } from "../config/env.js";
import { forwardChromeDevtools, listPages, waitForDevtools } from "../infrastructure/android/chrome-cdp.js";
import { assertSchemaUpToDate, createPrisma } from "../infrastructure/database.js";
import { LISTING_PHOTO_URLS } from "../marketplaces/avito/selectors.js";
import { DEFAULT_MONITOR_CONFIG, MultiSlotMonitor } from "../modules/monitoring/multi-slot-monitor.js";
import { CdpSlotBrowser } from "../modules/monitoring/slot-browser.js";
import type { Snapshot } from "../modules/monitoring/take-snapshot.js";
import { createPilotBot } from "../modules/notifications/telegram.js";
import { MONITORED_STATUSES, migrateLegacyStatuses } from "../modules/trackers/tracker-status.js";

/**
 * Multi-tab monitor on Chrome in the Android emulator: one AVD, one Chrome, MONITOR_SLOTS logical
 * search slots (default 2), each with its own tab and its own tracker from the database.
 *   VALIDATING / BASELINE -> checked right away: page assessed, baseline stored, ACTIVE (or DRAFT/ERROR + message)
 *   ACTIVE                -> once per cycle (MONITOR_CYCLE_SEC, default 120): new ids within the limit go to Telegram
 * Slots are processed one after another; a problem of one tracker never stops the other.
 * On the IP check page everything stops until you pass the check in Chrome on the emulator.
 *   npm run android:monitor
 */
const aenv = androidEnv();
const env = botEnv();
if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is required (run npm run tg:hello first)");
const OWNER = env.TELEGRAM_CHAT_ID;
const config = {
  ...DEFAULT_MONITOR_CONFIG,
  slotCount: Math.min(4, Math.max(1, Number(process.env.MONITOR_SLOTS ?? DEFAULT_MONITOR_CONFIG.slotCount))),
  cycleSec: Math.max(60, Number(process.env.MONITOR_CYCLE_SEC ?? DEFAULT_MONITOR_CONFIG.cycleSec)), // never below 60 s
  gapSec: Math.max(3, Number(process.env.TRACKER_GAP_SEC ?? DEFAULT_MONITOR_CONFIG.gapSec)),
  // MONITOR_PARK_TABS=0 keeps the Avito page open in the slot tab between checks (old behaviour)
  parkTabs: process.env.MONITOR_PARK_TABS !== "0",
  displayTz: env.DISPLAY_TZ,
};
const noPhotos = blockCatalogImages();
const AVITO_HOME = "https://www.avito.ru/";
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// ---------- device: one AVD, one Chrome ----------
const devices = await android.devices();
const device: AndroidDevice | undefined = devices.find((d) => d.serial() === aenv.ANDROID_SERIAL);
if (!device) throw new Error(`Target device ${aenv.ANDROID_SERIAL} not found`);
await forwardChromeDevtools(aenv.ADB_PATH, aenv.ANDROID_SERIAL, aenv.ANDROID_CDP_PORT);
log(`device ${aenv.ANDROID_SERIAL}, CDP tcp:${aenv.ANDROID_CDP_PORT} (adb: ${aenv.ADB_PATH})`);

async function openInChrome(url: string) {
  await device!.shell(`am start -W -a android.intent.action.VIEW -d "${url}" -p com.android.chrome`);
  log(`opened in Chrome (am start): ${url}`);
}

const browser = new CdpSlotBrowser({
  cdpPort: aenv.ANDROID_CDP_PORT,
  // keep the screen on: a sleeping emulator stops rendering and the page never finishes
  beforeLoad: () => device!.shell("input keyevent KEYCODE_WAKEUP").then(() => {}, () => {}),
  openTabFallback: () => openInChrome(AVITO_HOME),
  recover: () => bringChromeUp("DevTools stopped answering"),
  blockPhotoUrls: noPhotos ? LISTING_PHOTO_URLS : [],
  log,
});

/** adb forward + Chrome started + DevTools answering (fresh emulator boot, Chrome killed, adb restarted). */
async function bringChromeUp(why: string) {
  log(`${why}: re-forwarding tcp:${aenv.ANDROID_CDP_PORT} and waiting for Chrome`);
  await forwardChromeDevtools(aenv.ADB_PATH, aenv.ANDROID_SERIAL, aenv.ANDROID_CDP_PORT);
  if (await waitForDevtools(aenv.ANDROID_CDP_PORT, 3_000)) return;
  await openInChrome(AVITO_HOME);
  if (!(await waitForDevtools(aenv.ANDROID_CDP_PORT, 30_000))) throw new Error("Chrome DevTools did not answer within 30 s after am start");
  log("Chrome DevTools is up");
}

async function saveDebug(snap: Snapshot | null, tag: string) {
  if (!snap) return "(nothing to save)";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir("debug", { recursive: true });
  const base = `debug/${stamp}-android-${tag}`;
  await writeFile(`${base}.html`, snap.html).catch(() => {});
  return base;
}

// ---------- db / telegram ----------
const prisma = createPrisma();
await assertSchemaUpToDate(prisma);
const migrated = await migrateLegacyStatuses(prisma);
if (migrated) log(`${migrated} tracker(s) with old statuses moved to the new lifecycle`);

let monitor: MultiSlotMonitor | null = null;
const { bot, send, notify } = createPilotBot(
  env.BOT_TOKEN,
  OWNER,
  {
    status: () => monitor!.statusText(),
    pause: () => monitor!.pause(),
    resume: () => monitor!.resume(),
  },
  {
    prisma,
    displayTz: env.DISPLAY_TZ,
    intervalSec: config.cycleSec,
    onTrackersChanged: () => monitor!.trackersChanged(),
  },
);
monitor = new MultiSlotMonitor({ prisma, browser, notifier: { send, notify }, config, log, saveDebug });
bot.catch((e) => log("telegram handler error:", (e as Error)?.message ?? e));
bot.launch().catch((e) => log("telegram polling error:", e?.message ?? e));

// ---------- lifecycle ----------
let stopping = false;
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping… checks=${monitor!.stats.checks} loadsBetweenChecks=${monitor!.stats.loadsBetweenChecks.join(",")}`);
  monitor!.stop();
  bot.stop(sig);
  await prisma.$disconnect().catch(() => {});
  await Promise.all(devices.map((d) => d.close().catch(() => {})));
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

// Chrome not running yet (e.g. right after the emulator booted): start it and wait for DevTools before the first load
const tabs = await listPages(aenv.ANDROID_CDP_PORT).catch(() => []);
if (tabs.length === 0) await bringChromeUp("Chrome is not open").catch((e) => log((e as Error).message));
const initial = await prisma.tracker.groupBy({ by: ["status"], where: { status: { in: MONITORED_STATUSES } }, _count: true });
const count = (s: string) => initial.find((g) => g.status === s)?._count ?? 0;
log(
  `monitor started: slots=${config.slotCount} cycle=${config.cycleSec}s gap=${config.gapSec}s photos=${noPhotos ? "off" : "on"} active=${count("ACTIVE")} to-check=${count("VALIDATING") + count("BASELINE")}`,
);
await send(
  `▶️ Android-мониторинг запущен: ${config.slotCount} слота в одном Chrome. Активных трекеров: ${count("ACTIVE")}, на проверке: ${count("VALIDATING") + count("BASELINE")}. Полный цикл ${config.cycleSec} с.`,
).catch((e) => log("telegram send failed:", e?.message));

await monitor.run();

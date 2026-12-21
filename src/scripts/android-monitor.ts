import { mkdir, writeFile } from "node:fs/promises";
import { _android as android, type AndroidDevice } from "playwright";
import { androidEnv, botEnv } from "../config/env.js";
import { forwardChromeDevtools, listPages } from "../infrastructure/android/chrome-cdp.js";
import { createPrisma } from "../infrastructure/database.js";
import type { Tracker } from "../generated/prisma/client.js";
import { trackerMessages } from "../modules/bot/tracker-messages.js";
import { assessSnapshot, type Assessment } from "../modules/monitoring/assess-snapshot.js";
import { processSnapshot } from "../modules/monitoring/snapshot-store.js";
import { takeSnapshot, type Snapshot } from "../modules/monitoring/take-snapshot.js";
import { escapeHtml, formatPreliminaryAlert } from "../modules/notifications/alert-format.js";
import { createPilotBot } from "../modules/notifications/telegram.js";
import { MONITORED_STATUSES, migrateLegacyStatuses } from "../modules/trackers/tracker-status.js";

/**
 * Long-running monitor on Chrome in the Android emulator. Trackers come from the database
 * (created in the Telegram menu); one Chrome tab is navigated to each tracker's link in turn.
 *   VALIDATING / BASELINE -> checked right away: page assessed, baseline stored, ACTIVE (or DRAFT/ERROR + message)
 *   ACTIVE                -> every PILOT_INTERVAL_SEC: new ids within the limit go to Telegram
 * On the IP check page everything stops until you pass the check in Chrome on the emulator.
 *   npm run android:monitor
 */
const aenv = androidEnv();
const env = botEnv();
if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is required (run npm run tg:hello first)");
const OWNER = env.TELEGRAM_CHAT_ID;
const INTERVAL_SEC = Math.max(60, Number(process.env.PILOT_INTERVAL_SEC ?? 300)); // per tracker, never below 60 s
const GAP_SEC = Math.max(3, Number(process.env.TRACKER_GAP_SEC ?? 10)); // pause between two page loads
const MAX_BROWSER_ERRORS = 3; // consecutive CDP/browser failures before stopping everything
const MAX_TRACKER_ERRORS = 3; // consecutive bad pages of one ACTIVE tracker before it goes to ERROR
const VALIDATION_ATTEMPTS = 2; // a new link gets one more try on load problems before ERROR / DRAFT
const AUTO_PASS_WAIT_MS = 10_000; // a check page sometimes redirects to results by itself
const WATCH_EVERY_MS = 5_000; // while blocked: re-read the open page, never reload
const AVITO_HOME = "https://www.avito.ru/";

type State = "RUNNING" | "PAUSED" | "BLOCKED";
let state: State = "RUNNING";
let stopping = false;
let wake: (() => void) | null = null;
let poked = false; // a tracker was queued while no sleep was running: skip the next sleep
let browserErrors = 0;
const trackerErrors = new Map<string, number>();
const validationTries = new Map<string, number>();
const lastLoadAt = new Map<string, number>(); // tracker id -> ms

const stats = {
  started: new Date(),
  loads: 0,
  lastLoadAt: null as Date | null,
  alerts: 0,
  started_trackers: 0,
  lastReason: "",
  checks: 0,
  autoPassed: 0,
  loadsSinceCheck: 0,
  loadsBetweenChecks: [] as number[],
  blockedAt: null as Date | null,
};

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const fmtTime = (d: Date | null) => d?.toLocaleTimeString("ru-RU", { timeZone: env.DISPLAY_TZ }) ?? "—";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleep = (ms: number) =>
  new Promise<void>((r) => {
    if (poked) return (poked = false), r();
    const t = setTimeout(r, ms);
    wake = () => (clearTimeout(t), r());
  });
function poke() {
  poked = true;
  wake?.();
}

// ---------- device ----------
const devices = await android.devices();
const device: AndroidDevice | undefined = devices.find((d) => d.serial() === aenv.ANDROID_SERIAL);
if (!device) throw new Error(`Target device ${aenv.ANDROID_SERIAL} not found`);
await forwardChromeDevtools(aenv.ADB_PATH, aenv.ANDROID_SERIAL, aenv.ANDROID_CDP_PORT);
log(`device ${aenv.ANDROID_SERIAL}, CDP tcp:${aenv.ANDROID_CDP_PORT} (adb: ${aenv.ADB_PATH})`);

async function openInChrome(url: string) {
  await device!.shell(`am start -W -a android.intent.action.VIEW -d "${url}" -p com.android.chrome`);
  log(`opened in Chrome (am start): ${url}`);
}

/** keep the screen on: a sleeping emulator stops rendering and the page never finishes */
const wakeScreen = () => device!.shell("input keyevent KEYCODE_WAKEUP").catch(() => {});

/** Browser adapter: opens the tracker's link in the work tab and reads the page. */
async function loadSearch(url: string): Promise<Snapshot> {
  await wakeScreen();
  const opts = { cdpPort: aenv.ANDROID_CDP_PORT, searchUrl: url };
  try {
    return await takeSnapshot({ ...opts, navigate: true });
  } catch (e) {
    if (!/no open tab/.test((e as Error).message)) throw e;
    log("no tab in Chrome -> opening the link with am start");
    await openInChrome(url);
    return takeSnapshot({ ...opts, findTabTimeoutMs: 15_000 });
  }
}

/** Reads whatever the work tab shows now, no navigation (IP check page). */
const readCurrent = (readyTimeoutMs: number) =>
  takeSnapshot({ cdpPort: aenv.ANDROID_CDP_PORT, searchUrl: AVITO_HOME, anyTab: true, readyTimeoutMs }).catch(() => null);

// ---------- db / telegram ----------
const prisma = createPrisma();
const migrated = await migrateLegacyStatuses(prisma);
if (migrated) log(`${migrated} tracker(s) with old statuses moved to the new lifecycle`);

function resumeRunning(reason: string) {
  state = "RUNNING";
  browserErrors = 0;
  log(`RESUMED: ${reason}`);
  poke();
}

async function statusText() {
  const counts = await prisma.tracker.groupBy({ by: ["status"], where: { status: { not: "DELETED" } }, _count: true });
  return [
    `Состояние: ${state}${state === "BLOCKED" ? ` (${stats.lastReason}, с ${fmtTime(stats.blockedAt)})` : ""}`,
    `Трекеры: ${counts.map((c) => `${c.status} ${c._count}`).join(", ") || "нет"}`,
    `Android, интервал ${INTERVAL_SEC} с на трекер, пауза между загрузками ${GAP_SEC} с · работает с ${fmtTime(stats.started)}`,
    `Загрузок страниц: ${stats.loads}, последняя: ${fmtTime(stats.lastLoadAt)}`,
    `Алертов: ${stats.alerts}, запущено трекеров: ${stats.started_trackers}`,
    `Проверок (вручную): ${stats.checks}, прошли сами: ${stats.autoPassed}`,
    `Загрузок между проверками: ${stats.loadsBetweenChecks.join(", ") || "—"}; с последней: ${stats.loadsSinceCheck}`,
  ].join("\n");
}

const { bot, send, notify } = createPilotBot(
  env.BOT_TOKEN,
  OWNER,
  {
    status: statusText,
    pause: () => ((state = "PAUSED"), "Пауза. /resume — продолжить."),
    resume: () => {
      if (state === "RUNNING") return "Уже работает.";
      resumeRunning("/resume");
      return "Продолжаю. Следующая проверка сейчас.";
    },
  },
  {
    prisma,
    displayTz: env.DISPLAY_TZ,
    intervalSec: INTERVAL_SEC,
    onTrackersChanged: () => {
      if (state === "RUNNING") return poke(), undefined;
      return state === "PAUSED"
        ? "Мониторинг сейчас на паузе (/resume), проверю ссылку после возобновления."
        : "Сейчас Avito просит проверку в Chrome на эмуляторе, проверю ссылку, как только она будет пройдена.";
    },
  },
);
bot.catch((e) => log("telegram handler error:", (e as Error)?.message ?? e));
bot.launch().catch((e) => log("telegram polling error:", e?.message ?? e));

async function saveDebug(snap: Snapshot | null, tag: string) {
  if (!snap) return "(nothing to save)";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir("debug", { recursive: true });
  const base = `debug/${stamp}-android-${tag}`;
  await writeFile(`${base}.html`, snap.html).catch(() => {});
  return base;
}

// ---------- global stop / check page ----------
async function stopAll(reason: string, isFirewall: boolean, snap: Snapshot | null) {
  state = "BLOCKED";
  stats.lastReason = reason;
  stats.blockedAt = new Date();
  if (isFirewall) {
    stats.checks++;
    stats.loadsBetweenChecks.push(stats.loadsSinceCheck);
    stats.loadsSinceCheck = 0;
  }
  const base = await saveDebug(snap, isFirewall ? "check" : "blocked");
  log(`STOPPED: ${reason}. saved ${base}.html`);
  const text = isFirewall
    ? [
        `⛔ <b>Avito просит проверку</b> («Доступ ограничен: проблема с IP»).`,
        "",
        "Пройдите её <b>в Chrome на эмуляторе</b>. После прохождения я продолжу сам. /resume — если не продолжил.",
        "",
        `Загрузок до проверки: ${stats.loadsBetweenChecks.at(-1)}`,
      ].join("\n")
    : [`⛔ <b>Мониторинг остановлен</b>`, `Причина: ${escapeHtml(reason)}`, "", "Посмотрите Chrome на эмуляторе, затем /resume."].join("\n");
  await send(text).catch((e) => log("telegram send failed:", e?.message));
  if (isFirewall) void watchForPassedCheck();
}

/** No reloads: only re-reads the tab that is already open. */
async function watchForPassedCheck() {
  while (!stopping && state === "BLOCKED") {
    await pause(WATCH_EVERY_MS);
    if (state !== "BLOCKED") return;
    const snap = await readCurrent(3_000);
    if (snap?.pageState === "SERP" && snap.result.status !== "NO_SERP") {
      const minutes = Math.round((Date.now() - (stats.blockedAt?.getTime() ?? Date.now())) / 60000);
      resumeRunning("check passed");
      await send(`✅ Проверка пройдена (через ~${minutes} мин), продолжаю мониторинг.`).catch(() => {});
      return;
    }
  }
}

// ---------- one tracker ----------
async function setStatus(t: Tracker, status: string) {
  await prisma.tracker.update({ where: { id: t.id }, data: { status } });
}

/** VALIDATING / BASELINE: decides whether the link may be monitored at all. */
async function validate(t: Tracker, snap: Snapshot, a: Assessment) {
  const tries = (validationTries.get(t.id) ?? 0) + 1;
  const transient = a.kind === "LOAD_ERROR" || a.kind === "NOT_SEARCH";
  if (transient && tries < VALIDATION_ATTEMPTS) {
    validationTries.set(t.id, tries);
    log(`  validate ${t.key}: ${a.kind}, one more try`);
    return;
  }
  validationTries.delete(t.id);

  const emptyAllowed = t.status === "BASELINE"; // the user pressed "start anyway"
  if (a.kind === "OK" || (a.kind === "EMPTY" && emptyAllowed)) {
    const cards = a.kind === "OK" ? a.cards : [];
    if (t.status !== "BASELINE") await setStatus(t, "BASELINE");
    const outcome = await processSnapshot(prisma, { id: t.id, maxPrice: t.maxPrice, baselineAt: null }, cards, snap.capturedAt);
    const saved = outcome.kind === "BASELINE" ? outcome.saved : 0;
    stats.started_trackers++;
    log(`  validate ${t.key}: ACTIVE, baseline ${saved} ids (${cards.length} cards)`);
    await notify(trackerMessages.started(t, cards.length)).catch((e) => log("telegram send failed:", e?.message));
    return;
  }

  switch (a.kind) {
    case "EMPTY":
      await setStatus(t, "DRAFT");
      log(`  validate ${t.key}: empty results -> DRAFT`);
      return void (await notify(trackerMessages.empty(t)).catch(() => {}));
    case "NOT_SEARCH": {
      await setStatus(t, "DRAFT");
      const base = await saveDebug(snap, "not-search");
      log(`  validate ${t.key}: not a results page -> DRAFT (${base}.html)`);
      return void (await notify(trackerMessages.notSearch(t)).catch(() => {}));
    }
    case "OFF_SITE":
      await setStatus(t, "DRAFT");
      log(`  validate ${t.key}: redirected to ${a.host} -> DRAFT`);
      return void (await notify(trackerMessages.offSite(t, a.host)).catch(() => {}));
    case "LOAD_ERROR":
      await setStatus(t, "ERROR");
      log(`  validate ${t.key}: ${a.reason} -> ERROR`);
      return void (await notify(trackerMessages.loadError(t, a.reason)).catch(() => {}));
    case "PARSE_ERROR": {
      await setStatus(t, "ERROR");
      const base = await saveDebug(snap, "parse-error");
      log(`  validate ${t.key}: PARSE ERROR -> ERROR. ${a.warnings.length} warnings: ${a.warnings.slice(0, 5).join("; ")} (${base}.html)`);
      return void (await notify(trackerMessages.parseError(t)).catch(() => {}));
    }
  }
}

async function trackerFailed(t: Tracker, reason: string, snap: Snapshot) {
  const n = (trackerErrors.get(t.id) ?? 0) + 1;
  trackerErrors.set(t.id, n);
  log(`  ${t.key}: problem ${n}/${MAX_TRACKER_ERRORS}: ${reason}`);
  if (n < MAX_TRACKER_ERRORS) return;
  trackerErrors.delete(t.id);
  await setStatus(t, "ERROR");
  const base = await saveDebug(snap, "tracker-error");
  log(`  ${t.key}: -> ERROR (${base}.html)`);
  await notify(trackerMessages.stopped(t, `${reason} (${MAX_TRACKER_ERRORS} раза подряд)`)).catch(() => {});
}

/** ACTIVE: the existing compare + notify path. */
async function monitorActive(t: Tracker, snap: Snapshot, a: Assessment) {
  switch (a.kind) {
    case "OFF_SITE":
      return stopAll(`переадресация на ${a.host}`, false, snap);
    case "LOAD_ERROR":
      return trackerFailed(t, a.reason, snap);
    case "NOT_SEARCH":
      return trackerFailed(t, "нет блока выдачи", snap);
    case "PARSE_ERROR":
      log(`  ${t.key}: parser warnings: ${a.warnings.slice(0, 5).join("; ")}`);
      return trackerFailed(t, "карточки не читаются, возможно, изменилась вёрстка", snap);
    case "EMPTY":
      trackerErrors.delete(t.id);
      return log(`  ${t.key}: empty result page — nothing to do`);
    case "FIREWALL":
      return; // handled before
  }
  trackerErrors.delete(t.id);
  if (a.warnings.length) log(`  ${t.key}: parser warnings:`, a.warnings.join("; "));

  const now = snap.capturedAt;
  const outcome = await processSnapshot(prisma, t, a.cards, now);
  const tm = snap.timings;
  const timing = `ready=${tm.readyMs}ms read=${tm.readMs}ms cards=${a.cards.length} loadsSinceCheck=${stats.loadsSinceCheck}`;
  if (outcome.kind === "BASELINE") return log(`  ${t.key}: BASELINE saved ${outcome.saved} ids (${timing})`); // only if baselineAt was lost
  if (outcome.kind === "REBASELINE") {
    log(`  ${t.key}: all ${outcome.saved} cards unknown -> stale baseline refreshed without alerts (${timing})`);
    await send(
      `♻️ <b>${escapeHtml(t.name)}</b>: давно не проверялся, все ${outcome.saved} объявлений на странице новые. Запомнил их без уведомлений, дальше пришлю только свежие.`,
    ).catch(() => {});
    return;
  }

  log(`  ${t.key}: ok, new=${outcome.candidates.length} (${timing})`);
  for (const c of outcome.candidates) {
    if (c.classification.kind !== "ALERT") {
      log(`    new ${c.card.externalId} skipped: ${c.classification.kind} (${c.card.priceRaw})`);
      continue;
    }
    const text = formatPreliminaryAlert(
      {
        title: c.card.title,
        url: c.card.url,
        price: c.card.price!,
        maxPrice: t.maxPrice,
        level: c.classification.level,
        d: c.classification.d,
        trackerName: t.name,
        detectedAt: now,
        position: c.card.position,
        timeRaw: c.card.timeRaw,
      },
      env.DISPLAY_TZ,
    );
    try {
      await send(text, c.card.url);
      stats.alerts++;
      await prisma.trackerMatch.update({ where: { id: c.matchId }, data: { processingStatus: "ALERTED" } });
      log(`    ALERT ${c.card.externalId} ${c.card.price} ₽ pos ${c.card.position}`);
    } catch (e) {
      // not retried blindly: Telegram may have accepted it (ТЗ: SEND_UNKNOWN)
      await prisma.trackerMatch.update({ where: { id: c.matchId }, data: { processingStatus: "SEND_UNKNOWN" } });
      log(`    alert send failed for ${c.card.externalId}:`, (e as Error).message);
    }
  }
}

async function checkTracker(id: string) {
  // re-read: the user may have paused, deleted or changed it since the list was taken
  const t = await prisma.tracker.findUnique({ where: { id } });
  if (!t || !MONITORED_STATUSES.includes(t.status as (typeof MONITORED_STATUSES)[number])) return;
  lastLoadAt.set(t.id, Date.now());
  log(`${t.status} ${t.key} «${t.name}»`);

  let snap: Snapshot;
  try {
    snap = await loadSearch(t.searchUrl);
    browserErrors = 0;
  } catch (e) {
    browserErrors++;
    log(`  browser problem ${browserErrors}/${MAX_BROWSER_ERRORS}: ${(e as Error).message}`);
    if (browserErrors >= MAX_BROWSER_ERRORS) await stopAll(`браузер не отвечает: ${(e as Error).message}`, false, null);
    return;
  }
  stats.loads++;
  stats.loadsSinceCheck++;
  stats.lastLoadAt = new Date();

  let a = assessSnapshot(snap);
  if (a.kind === "FIREWALL") {
    await pause(AUTO_PASS_WAIT_MS);
    const again = await readCurrent(5_000);
    if (again?.pageState !== "SERP") {
      lastLoadAt.delete(t.id); // load it first after the check is passed
      return stopAll("страница проверки IP", true, again ?? snap);
    }
    stats.autoPassed++;
    log("  check page redirected to results by itself");
    snap = again;
    a = assessSnapshot(again);
  }

  if (t.status === "ACTIVE") return monitorActive(t, snap, a);
  try {
    await validate(t, snap, a);
  } catch (e) {
    // never leave a broken link in VALIDATING: it would be retried forever
    log(`  validate ${t.key}: failed -> ERROR: ${(e as Error).message}`);
    await setStatus(t, "ERROR").catch(() => {});
    await notify(trackerMessages.loadError(t, "внутренняя ошибка, подробности в логе")).catch(() => {});
  }
}

/** New / re-checked links first, then ACTIVE trackers whose interval is over. */
async function dueTrackers(): Promise<{ due: string[]; nextInMs: number }> {
  const rows = await prisma.tracker.findMany({
    where: { status: { in: MONITORED_STATUSES } },
    select: { id: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const now = Date.now();
  const urgent = rows.filter((r) => r.status !== "ACTIVE").map((r) => r.id);
  let nextInMs = 24 * 3600 * 1000; // nothing to watch: sleep until poked
  const ready: string[] = [];
  for (const r of rows.filter((r) => r.status === "ACTIVE")) {
    const left = (lastLoadAt.get(r.id) ?? 0) + INTERVAL_SEC * 1000 - now;
    if (left <= 0) ready.push(r.id);
    else nextInMs = Math.min(nextInMs, left);
  }
  return { due: [...urgent, ...ready], nextInMs };
}

// ---------- lifecycle ----------
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping… checks=${stats.checks} loadsBetweenChecks=${stats.loadsBetweenChecks.join(",")}`);
  wake?.();
  bot.stop(sig);
  await prisma.$disconnect().catch(() => {});
  await Promise.all(devices.map((d) => d.close().catch(() => {})));
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

const tabs = await listPages(aenv.ANDROID_CDP_PORT).catch(() => []);
if (tabs.length === 0) await openInChrome(AVITO_HOME); // Chrome not running yet: start it, the work tab gets navigated later
const initial = await prisma.tracker.groupBy({ by: ["status"], where: { status: { in: MONITORED_STATUSES } }, _count: true });
const count = (s: string) => initial.find((g) => g.status === s)?._count ?? 0;
log(`monitor started: interval=${INTERVAL_SEC}s gap=${GAP_SEC}s active=${count("ACTIVE")} to-check=${count("VALIDATING") + count("BASELINE")}`);
await send(
  `▶️ Android-мониторинг запущен. Активных трекеров: ${count("ACTIVE")}, на проверке: ${count("VALIDATING") + count("BASELINE")}. Интервал ${INTERVAL_SEC} с.`,
).catch((e) => log("telegram send failed:", e?.message));

let firstLoad = true;
while (!stopping) {
  if (state !== "RUNNING") {
    await sleep(24 * 3600 * 1000); // woken by /resume, a passed check or shutdown
    continue;
  }
  let plan: Awaited<ReturnType<typeof dueTrackers>>;
  try {
    plan = await dueTrackers();
  } catch (e) {
    log("database error:", (e as Error).message);
    await sleep(30_000);
    continue;
  }
  if (plan.due.length === 0) {
    await sleep(plan.nextInMs);
    continue;
  }
  for (const id of plan.due) {
    if (stopping || state !== "RUNNING") break;
    if (!firstLoad) await pause(GAP_SEC * 1000);
    firstLoad = false;
    try {
      await checkTracker(id);
    } catch (e) {
      log("tracker check error:", (e as Error).message);
    }
  }
}

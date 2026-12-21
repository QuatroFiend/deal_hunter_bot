import { mkdir, writeFile } from "node:fs/promises";
import { _android as android, type AndroidDevice } from "playwright";
import { androidEnv, botEnv } from "../config/env.js";
import { forwardChromeDevtools } from "../infrastructure/android/chrome-cdp.js";
import { createPrisma } from "../infrastructure/database.js";
import { ALLOWED_HOSTS } from "../marketplaces/avito/selectors.js";
import { processSnapshot } from "../modules/monitoring/snapshot-store.js";
import { takeSnapshot, type Snapshot } from "../modules/monitoring/take-snapshot.js";
import { escapeHtml, formatPreliminaryAlert } from "../modules/notifications/alert-format.js";
import { createPilotBot } from "../modules/notifications/telegram.js";
import { ANDROID_PILOT_TRACKER } from "../pilot/tracker-config.js";

/**
 * Long-running monitor on Chrome in the Android emulator:
 * every PILOT_INTERVAL_SEC the open search tab is reloaded over CDP, the snapshot is stored,
 * new ids within the limit go to Telegram. On the IP check page it stops and waits for you
 * to pass the check in Chrome on the emulator, then continues by itself.
 *   npm run android:monitor
 */
const aenv = androidEnv();
const env = botEnv();
if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is required (run npm run tg:hello first)");
const OWNER = env.TELEGRAM_CHAT_ID;
const INTERVAL_SEC = Math.max(60, Number(process.env.PILOT_INTERVAL_SEC ?? 300)); // never below 60 s
const MAX_ERRORS = 3; // consecutive failed snapshots before stopping
const AUTO_PASS_WAIT_MS = 10_000; // a check page sometimes redirects to results by itself
const WATCH_EVERY_MS = 5_000; // while blocked: re-read the open page, never reload
const TRACKER = ANDROID_PILOT_TRACKER;

type State = "RUNNING" | "PAUSED" | "BLOCKED";
let state: State = "RUNNING";
let stopping = false;
let wake: (() => void) | null = null;
let errors = 0;
let reuseCurrentPage = true; // first cycle reads the tab just opened by am start

const stats = {
  started: new Date(),
  reloads: 0,
  cycles: 0,
  lastCycleAt: null as Date | null,
  lastCards: 0,
  alerts: 0,
  lastReason: "",
  checks: 0,
  autoPassed: 0,
  reloadsSinceCheck: 0,
  reloadsBetweenChecks: [] as number[],
  blockedAt: null as Date | null,
};

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const fmtTime = (d: Date | null) => d?.toLocaleTimeString("ru-RU", { timeZone: env.DISPLAY_TZ }) ?? "—";
const sleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    wake = () => (clearTimeout(t), r());
  });

// ---------- device ----------
const devices = await android.devices();
const device: AndroidDevice | undefined = devices.find((d) => d.serial() === aenv.ANDROID_SERIAL);
if (!device) throw new Error(`Target device ${aenv.ANDROID_SERIAL} not found`);
await forwardChromeDevtools(aenv.ADB_PATH, aenv.ANDROID_SERIAL, aenv.ANDROID_CDP_PORT);
log(`device ${aenv.ANDROID_SERIAL}, CDP tcp:${aenv.ANDROID_CDP_PORT} (adb: ${aenv.ADB_PATH})`);

async function openSearchTab() {
  await device!.shell(`am start -W -a android.intent.action.VIEW -d "${TRACKER.searchUrl}" -p com.android.chrome`);
  log("search opened in Chrome (am start)");
}

/** keep the screen on: a sleeping emulator stops rendering and the page never finishes */
const wakeScreen = () => device!.shell("input keyevent KEYCODE_WAKEUP").catch(() => {});

async function snapshot(reload: boolean): Promise<Snapshot> {
  await wakeScreen();
  const opts = { cdpPort: aenv.ANDROID_CDP_PORT, searchUrl: TRACKER.searchUrl, closeDuplicates: true };
  try {
    return await takeSnapshot({ ...opts, reload });
  } catch (e) {
    if (!/search tab not found/.test((e as Error).message)) throw e;
    log("search tab is gone (closed or navigated away) -> opening it again");
    await openSearchTab();
    return takeSnapshot(opts);
  }
}

// ---------- db / telegram ----------
const prisma = createPrisma();
let tracker = await prisma.tracker.upsert({
  where: { key: TRACKER.key },
  create: { key: TRACKER.key, name: TRACKER.name, searchUrl: TRACKER.searchUrl, maxPrice: TRACKER.maxPrice },
  update: {},
});
if (tracker.searchUrl !== TRACKER.searchUrl || tracker.maxPrice !== TRACKER.maxPrice) {
  tracker = await prisma.tracker.update({
    where: { id: tracker.id },
    data: { searchUrl: TRACKER.searchUrl, maxPrice: TRACKER.maxPrice, name: TRACKER.name, baselineAt: null, status: "STARTING" },
  });
  log("tracker config changed -> new baseline");
}

function resumeRunning(reason: string) {
  state = "RUNNING";
  errors = 0;
  log(`RESUMED: ${reason}`);
  wake?.();
}

const { bot, send } = createPilotBot(env.BOT_TOKEN, OWNER, {
  status: () =>
    [
      `Состояние: ${state}${state === "BLOCKED" ? ` (${stats.lastReason}, с ${fmtTime(stats.blockedAt)})` : ""}`,
      `Android, интервал ${INTERVAL_SEC} с · работает с ${fmtTime(stats.started)}`,
      `Обновлений: ${stats.reloads}, циклов: ${stats.cycles}, карточек в последнем: ${stats.lastCards}`,
      `Последний цикл: ${fmtTime(stats.lastCycleAt)}`,
      `Алертов: ${stats.alerts}`,
      `Проверок (вручную): ${stats.checks}, прошли сами: ${stats.autoPassed}`,
      `Обновлений между проверками: ${stats.reloadsBetweenChecks.join(", ") || "—"}; с последней: ${stats.reloadsSinceCheck}`,
    ].join("\n"),
  pause: () => ((state = "PAUSED"), "Пауза. /resume — продолжить."),
  resume: () => {
    if (state === "RUNNING") return "Уже работает.";
    resumeRunning("/resume");
    return "Продолжаю. Следующая проверка сейчас.";
  },
}, { prisma, displayTz: env.DISPLAY_TZ, intervalSec: INTERVAL_SEC });
bot.launch().catch((e) => log("telegram polling error:", e?.message ?? e));

async function saveDebug(snap: Snapshot | null, tag: string) {
  if (!snap) return "(nothing to save)";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir("debug", { recursive: true });
  const base = `debug/${stamp}-android-${tag}`;
  await writeFile(`${base}.html`, snap.html).catch(() => {});
  return base;
}

// ---------- stop / check page ----------
async function stopForCheck(reason: string, isFirewall: boolean, snap: Snapshot | null) {
  state = "BLOCKED";
  stats.lastReason = reason;
  stats.blockedAt = new Date();
  if (isFirewall) {
    stats.checks++;
    stats.reloadsBetweenChecks.push(stats.reloadsSinceCheck);
    stats.reloadsSinceCheck = 0;
  }
  const base = await saveDebug(snap, isFirewall ? "check" : "blocked");
  log(`STOPPED: ${reason}. saved ${base}.html`);
  const text = isFirewall
    ? [
        `⛔ <b>Avito просит проверку</b> («Доступ ограничен: проблема с IP»).`,
        "",
        "Пройдите её <b>в Chrome на эмуляторе</b>. После прохождения я продолжу сам. /resume — если не продолжил.",
        "",
        `Обновлений до проверки: ${stats.reloadsBetweenChecks.at(-1)} (интервал ${INTERVAL_SEC} с)`,
      ].join("\n")
    : [`⛔ <b>Мониторинг остановлен</b>`, `Причина: ${escapeHtml(reason)}`, "", "Посмотрите Chrome на эмуляторе, затем /resume."].join("\n");
  await send(text).catch((e) => log("telegram send failed:", e?.message));
  if (isFirewall) void watchForPassedCheck();
}

/** No reloads: only re-reads the tab that is already open. */
async function watchForPassedCheck() {
  while (!stopping && state === "BLOCKED") {
    await new Promise((r) => setTimeout(r, WATCH_EVERY_MS));
    if (state !== "BLOCKED") return;
    const snap = await takeSnapshot({ cdpPort: aenv.ANDROID_CDP_PORT, searchUrl: TRACKER.searchUrl, readyTimeoutMs: 3_000 }).catch(() => null);
    if (snap?.pageState === "SERP" && snap.result.status === "OK") {
      const minutes = Math.round((Date.now() - (stats.blockedAt?.getTime() ?? Date.now())) / 60000);
      reuseCurrentPage = true;
      resumeRunning("check passed");
      await send(`✅ Проверка пройдена (через ~${minutes} мин), продолжаю мониторинг.`).catch(() => {});
      return;
    }
  }
}

async function fail(reason: string, snap: Snapshot | null) {
  errors++;
  log(`snapshot problem ${errors}/${MAX_ERRORS}: ${reason}`);
  if (errors >= MAX_ERRORS) await stopForCheck(`${reason} (${MAX_ERRORS} раза подряд)`, false, snap);
}

// ---------- one cycle ----------
async function cycle() {
  const reload = !reuseCurrentPage;
  reuseCurrentPage = false;
  let snap: Snapshot;
  try {
    snap = await snapshot(reload);
  } catch (e) {
    return fail(`ошибка снапшота: ${(e as Error).message}`, null);
  }
  if (reload) {
    stats.reloads++;
    stats.reloadsSinceCheck++;
  }

  if (snap.pageState === "FIREWALL") {
    await new Promise((r) => setTimeout(r, AUTO_PASS_WAIT_MS));
    const again = await takeSnapshot({ cdpPort: aenv.ANDROID_CDP_PORT, searchUrl: TRACKER.searchUrl, readyTimeoutMs: 5_000 }).catch(() => null);
    if (again?.pageState === "SERP") {
      stats.autoPassed++;
      log("check page redirected to results by itself");
      snap = again;
    } else {
      return stopForCheck("страница проверки IP", true, again ?? snap);
    }
  }

  const host = (() => {
    try {
      return new URL(snap.pageUrl).hostname;
    } catch {
      return "?";
    }
  })();
  if (!ALLOWED_HOSTS.has(host)) return stopForCheck(`переадресация на ${host}`, false, snap);
  if (snap.timedOut) return fail("страница не догрузилась", snap);
  if (snap.pageState === "UNKNOWN") return fail("неизвестная страница без выдачи", snap);

  const res = snap.result;
  stats.cycles++;
  stats.lastCycleAt = new Date();
  if (res.status === "NO_SERP") return fail("нет блока выдачи", snap);
  if (res.status === "BROKEN") return stopForCheck(`карточки не читаются (${res.warnings.length} ошибок) — возможно, изменилась вёрстка`, false, snap);
  errors = 0;
  if (res.status === "EMPTY") {
    stats.lastCards = 0;
    return log("empty result page — nothing to do");
  }
  stats.lastCards = res.cards.length;
  if (res.warnings.length) log("parser warnings:", res.warnings.join("; "));

  const now = snap.capturedAt;
  const outcome = await processSnapshot(prisma, tracker, res.cards, now);
  const t = snap.timings;
  const timing = `${reload ? "reload" : "read"} ready=${t.readyMs}ms read=${t.readMs}ms cards=${res.cards.length} reloadsSinceCheck=${stats.reloadsSinceCheck}`;

  if (outcome.kind === "BASELINE") {
    tracker = { ...tracker, baselineAt: now, status: "ACTIVE" };
    log(`BASELINE saved ${outcome.saved} ids (${timing})`);
    await send(`✅ Baseline: сохранено ${outcome.saved} объявлений без алертов.\nМониторинг запущен, проверка раз в ${INTERVAL_SEC} с.`).catch(() => {});
    return;
  }

  log(`cycle ok, new=${outcome.candidates.length} (${timing})`);
  for (const c of outcome.candidates) {
    if (c.classification.kind !== "ALERT") {
      log(`  new ${c.card.externalId} skipped: ${c.classification.kind} (${c.card.priceRaw})`);
      continue;
    }
    const text = formatPreliminaryAlert(
      {
        title: c.card.title,
        url: c.card.url,
        price: c.card.price!,
        maxPrice: tracker.maxPrice,
        level: c.classification.level,
        d: c.classification.d,
        trackerName: tracker.name,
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
      log(`  ALERT ${c.card.externalId} ${c.card.price} ₽ pos ${c.card.position}`);
    } catch (e) {
      // not retried blindly: Telegram may have accepted it (ТЗ: SEND_UNKNOWN)
      await prisma.trackerMatch.update({ where: { id: c.matchId }, data: { processingStatus: "SEND_UNKNOWN" } });
      log(`  alert send failed for ${c.card.externalId}:`, (e as Error).message);
    }
  }
}

// ---------- lifecycle ----------
async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping… checks=${stats.checks} reloadsBetweenChecks=${stats.reloadsBetweenChecks.join(",")}`);
  wake?.();
  bot.stop(sig);
  await prisma.$disconnect().catch(() => {});
  await Promise.all(devices.map((d) => d.close().catch(() => {})));
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await openSearchTab();
log(`monitor started: tracker=${tracker.key} interval=${INTERVAL_SEC}s baseline=${tracker.baselineAt ? "exists" : "pending"}`);
await send(
  `▶️ Android-мониторинг запущен. Интервал ${INTERVAL_SEC} с. ${tracker.baselineAt ? "Baseline уже есть — жду новых ID." : "Первый проход — baseline без алертов."}`,
).catch((e) => log("telegram send failed:", e?.message));

// fixed polling: interval between cycle STARTS, cycles never overlap
while (!stopping) {
  if (state !== "RUNNING") {
    await sleep(24 * 3600 * 1000); // woken by /resume, a passed check or shutdown
    continue;
  }
  const started = Date.now();
  try {
    await cycle();
  } catch (e) {
    log("cycle error:", (e as Error).message);
  }
  if (state !== "RUNNING") continue;
  const wait = started + INTERVAL_SEC * 1000 - Date.now();
  if (wait > 0 && !stopping) await sleep(wait);
}

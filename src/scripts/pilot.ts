import { mkdir, writeFile } from "node:fs/promises";
import { botEnv } from "../config/env.js";
import { openBrowser } from "../infrastructure/browser.js";
import { createPrisma } from "../infrastructure/database.js";
import { detectPageState } from "../marketplaces/avito/page-state.js";
import { SEARCH, ALLOWED_HOSTS, FIREWALL } from "../marketplaces/avito/selectors.js";
import { parseSearchPage } from "../marketplaces/avito/search-parser.js";
import { processSnapshot } from "../modules/monitoring/snapshot-store.js";
import { escapeHtml, formatPreliminaryAlert } from "../modules/notifications/alert-format.js";
import { createPilotBot } from "../modules/notifications/telegram.js";
import { PILOT_TRACKER } from "../pilot/tracker-config.js";

const env = botEnv();
if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is required (run npm run tg:hello first)");
const OWNER = env.TELEGRAM_CHAT_ID;
const INTERVAL_SEC = Math.max(60, Number(process.env.PILOT_INTERVAL_SEC ?? 300)); // default 5 min, never below 60 s
const MAX_NAV_ERRORS = 3;
const AUTO_PASS_WAIT_MS = 10_000; // a check page sometimes redirects to results by itself
const WATCH_EVERY_MS = 5_000; // while blocked: look at the open page, never reload

type State = "RUNNING" | "PAUSED" | "BLOCKED";
let state: State = "RUNNING";
let stopping = false;
let wake: (() => void) | null = null;
let navErrors = 0;
let reuseCurrentPage = false; // after a passed check the open page already shows fresh results

const stats = {
  started: new Date(),
  loads: 0,
  cycles: 0,
  lastCycleAt: null as Date | null,
  lastCards: 0,
  alerts: 0,
  lastReason: "",
  checks: 0, // manual checks required
  autoPassed: 0, // check pages that redirected by themselves
  loadsSinceCheck: 0,
  loadsBetweenChecks: [] as number[],
  blockedAt: null as Date | null,
};

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const fmtTime = (d: Date | null) => d?.toLocaleTimeString("ru-RU", { timeZone: env.DISPLAY_TZ }) ?? "—";
const sleep = (ms: number) =>
  new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    wake = () => (clearTimeout(t), r());
  });

const prisma = createPrisma();
const { context, page } = await openBrowser();

function resumeRunning(reason: string) {
  state = "RUNNING";
  navErrors = 0;
  log(`RESUMED: ${reason}`);
  wake?.();
}

const { bot, send } = createPilotBot(env.BOT_TOKEN, OWNER, {
  status: () =>
    [
      `Состояние: ${state}${state === "BLOCKED" ? ` (${stats.lastReason}, с ${fmtTime(stats.blockedAt)})` : ""}`,
      `Интервал: ${INTERVAL_SEC} с · работает с ${fmtTime(stats.started)}`,
      `Загрузок: ${stats.loads}, циклов: ${stats.cycles}, карточек в последнем: ${stats.lastCards}`,
      `Последний цикл: ${fmtTime(stats.lastCycleAt)}`,
      `Алертов: ${stats.alerts}`,
      `Проверок (вручную): ${stats.checks}, прошли сами: ${stats.autoPassed}`,
      `Загрузок между проверками: ${stats.loadsBetweenChecks.join(", ") || "—"}; с последней: ${stats.loadsSinceCheck}`,
    ].join("\n"),
  pause: () => ((state = "PAUSED"), "Пауза. /resume — продолжить."),
  resume: () => {
    if (state === "RUNNING") return "Уже работает.";
    resumeRunning("/resume");
    return "Продолжаю. Следующая проверка сейчас.";
  },
});
bot.launch().catch((e) => log("telegram polling error:", e?.message ?? e));

// tracker row: changing URL or limit starts a new baseline (history kept)
let tracker = await prisma.tracker.upsert({
  where: { key: PILOT_TRACKER.key },
  create: { key: PILOT_TRACKER.key, name: PILOT_TRACKER.name, searchUrl: PILOT_TRACKER.searchUrl, maxPrice: PILOT_TRACKER.maxPrice },
  update: {},
});
if (tracker.searchUrl !== PILOT_TRACKER.searchUrl || tracker.maxPrice !== PILOT_TRACKER.maxPrice) {
  tracker = await prisma.tracker.update({
    where: { id: tracker.id },
    data: { searchUrl: PILOT_TRACKER.searchUrl, maxPrice: PILOT_TRACKER.maxPrice, name: PILOT_TRACKER.name, baselineAt: null, status: "STARTING" },
  });
  log("tracker config changed -> new baseline");
}

async function saveDebug(tag: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir("debug", { recursive: true });
  const base = `debug/${stamp}-${tag}`;
  await writeFile(`${base}.html`, await page.content()).catch(() => {});
  await page.screenshot({ path: `${base}.png`, fullPage: false }).catch(() => {});
  return base;
}

/** Stops polling. For the IP check page: wait until the user passes it IN THIS WINDOW, then continue by itself. */
async function stopForCheck(reason: string, isFirewall: boolean) {
  state = "BLOCKED";
  stats.lastReason = reason;
  stats.blockedAt = new Date();
  if (isFirewall) {
    stats.checks++;
    stats.loadsBetweenChecks.push(stats.loadsSinceCheck);
    stats.loadsSinceCheck = 0;
  }
  const base = await saveDebug(isFirewall ? "check" : "blocked");
  await page.bringToFront().catch(() => {});
  log(`STOPPED: ${reason}. saved ${base}.html/.png. loads between checks: ${stats.loadsBetweenChecks.join(",")}`);

  const text = isFirewall
    ? [
        `⛔ <b>Avito просит проверку</b> («Доступ ограничен: проблема с IP»).`,
        "",
        "Пройдите её <b>в окне Chromium</b>, которое открыл бот на компьютере, — <b>не в Chrome</b>: у них разные cookie, проверка в Chrome боту не поможет.",
        "Окно выведено на передний план. После прохождения я продолжу сам. /resume — если не продолжил.",
        "",
        `Загрузок до проверки: ${stats.loadsBetweenChecks.at(-1)} (интервал ${INTERVAL_SEC} с)`,
      ].join("\n")
    : [`⛔ <b>Мониторинг остановлен</b>`, `Причина: ${escapeHtml(reason)}`, "", "Посмотрите окно Chromium на компьютере, затем /resume."].join(
        "\n",
      );
  await send(text).catch((e) => log("telegram send failed:", e?.message));
  if (isFirewall) void watchForPassedCheck();
}

/** No reloads: only re-reads the page that is already open. */
async function watchForPassedCheck() {
  while (!stopping && state === "BLOCKED") {
    await new Promise((r) => setTimeout(r, WATCH_EVERY_MS));
    if (state !== "BLOCKED") return; // /resume or /pause
    let html: string;
    try {
      html = await page.content();
    } catch {
      continue; // page is navigating right now
    }
    if (detectPageState(html) === "SERP" && parseSearchPage(html).status === "OK") {
      const minutes = Math.round((Date.now() - (stats.blockedAt?.getTime() ?? Date.now())) / 60000);
      reuseCurrentPage = true;
      resumeRunning("check passed");
      await send(`✅ Проверка пройдена (через ~${minutes} мин), продолжаю мониторинг.`).catch(() => {});
      return;
    }
  }
}

async function cycle() {
  const t0 = Date.now();
  let httpStatus: number | undefined;
  if (reuseCurrentPage) {
    reuseCurrentPage = false;
    log("using the page opened after the check (no extra reload)");
  } else {
    try {
      const resp = await page.goto(PILOT_TRACKER.searchUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      httpStatus = resp?.status();
      stats.loads++;
      stats.loadsSinceCheck++;
    } catch (e) {
      navErrors++;
      log(`navigation error ${navErrors}/${MAX_NAV_ERRORS}:`, (e as Error).message);
      if (navErrors >= MAX_NAV_ERRORS) await stopForCheck(`${MAX_NAV_ERRORS} ошибки загрузки подряд`, false);
      return;
    }
    navErrors = 0;
  }
  const tLoaded = Date.now();
  // results OR the IP check page, whichever appears first
  await page.waitForSelector(`${SEARCH.serp} ${SEARCH.card}, ${FIREWALL.form}`, { timeout: 15_000 }).catch(() => {});

  let html = await page.content();
  let pageState = detectPageState(html);
  if (pageState === "FIREWALL") {
    // sometimes the check passes by itself and redirects to results
    const ok = await page.waitForSelector(`${SEARCH.serp} ${SEARCH.card}`, { timeout: AUTO_PASS_WAIT_MS }).then(() => true, () => false);
    if (ok) {
      stats.autoPassed++;
      log(`check page (HTTP ${httpStatus}) redirected to results by itself`);
      html = await page.content();
      pageState = detectPageState(html);
    } else {
      return stopForCheck(`страница проверки IP (HTTP ${httpStatus ?? "?"})`, true);
    }
  }
  const tReady = Date.now();

  const host = new URL(page.url()).hostname;
  if (!ALLOWED_HOSTS.has(host)) return stopForCheck(`переадресация на ${host}`, false);
  if (pageState === "UNKNOWN") return stopForCheck(`неизвестная страница без выдачи (HTTP ${httpStatus ?? "?"})`, false);
  if (httpStatus && httpStatus !== 200) log(`HTTP ${httpStatus}, but results page is present — continuing`);

  const res = parseSearchPage(html);
  stats.cycles++;
  stats.lastCycleAt = new Date();
  if (res.status === "NO_SERP") return stopForCheck("нет блока выдачи", false);
  if (res.status === "BROKEN") return stopForCheck(`карточки не читаются (${res.warnings.length} ошибок) — возможно, изменилась вёрстка`, false);
  if (res.status === "EMPTY") {
    stats.lastCards = 0;
    return log("empty result page — nothing to do");
  }
  stats.lastCards = res.cards.length;
  if (res.warnings.length) log("parser warnings:", res.warnings.join("; "));

  const now = new Date();
  const outcome = await processSnapshot(prisma, tracker, res.cards, now);
  const timing = `load=${tLoaded - t0}ms ready=${tReady - tLoaded}ms cards=${res.cards.length} loadsSinceCheck=${stats.loadsSinceCheck}`;

  if (outcome.kind === "BASELINE") {
    tracker = { ...tracker, baselineAt: now, status: "ACTIVE" };
    log(`BASELINE saved ${outcome.saved} ids (${timing})`);
    await send(`✅ Baseline: сохранено ${outcome.saved} объявлений без алертов.\nМониторинг запущен, проверка раз в ${INTERVAL_SEC} с.`);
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

async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  log(`${sig}: stopping… checks=${stats.checks} loadsBetweenChecks=${stats.loadsBetweenChecks.join(",")}`);
  wake?.();
  bot.stop(sig);
  await context.close().catch(() => {});
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

log(`pilot started: tracker=${tracker.key} interval=${INTERVAL_SEC}s baseline=${tracker.baselineAt ? "exists" : "pending"}`);
await send(`▶️ Пилот запущен. Интервал ${INTERVAL_SEC} с. ${tracker.baselineAt ? "Baseline уже есть — жду новых ID." : "Первый проход — baseline без алертов."}`).catch(
  (e) => log("telegram send failed:", e?.message),
);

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

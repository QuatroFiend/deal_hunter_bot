import type { PrismaClient, Tracker } from "../../generated/prisma/client.js";
import type { CatalogLayout } from "../../marketplaces/avito/catalog/layout-detector.js";
import { categorySegment, detectCategory } from "../../marketplaces/avito/category-detector.js";
import { trackerMessages, type BotMessage } from "../bot/tracker-messages.js";
import { escapeHtml, formatPreliminaryAlert } from "../notifications/alert-format.js";
import { assessSnapshot, unreadablePrices, type Assessment } from "./assess-snapshot.js";
import { DevtoolsUnavailableError, type SlotBrowser } from "./slot-browser.js";
import { isMonitored, planSlots } from "./slots.js";
import { processSnapshot } from "./snapshot-store.js";
import type { Snapshot } from "./take-snapshot.js";

/**
 * Multi-tab monitor: one Android emulator, one Chrome, N logical search slots (a tab each).
 * Every tracker lives in its own slot: own link, limit, baseline and history (rows by tracker id).
 * Slots are processed strictly one after another, never two page loads at once. A bad page,
 * a broken tab or an exception of one tracker is counted for that tracker only; the others go on.
 * Only what concerns the whole browser stops everything: the IP check page (one Chrome, one IP)
 * and Chrome not answering on several loads in a row.
 * Slot, last check time and error count are stored in trackers (PostgreSQL), so a restart keeps them.
 */
export interface MonitorConfig {
  slotCount: number;
  /** a full cycle (every slot once) starts every cycleSec */
  cycleSec: number;
  /** pause between two page loads */
  gapSec: number;
  maxTrackerErrors: number;
  validationAttempts: number;
  maxBrowserErrors: number;
  autoPassWaitMs: number;
  watchEveryMs: number;
  /** after each read, put the slot's tab on about:blank (never while the IP check page is shown) */
  parkTabs: boolean;
  displayTz: string;
}

export const DEFAULT_MONITOR_CONFIG: Omit<MonitorConfig, "displayTz"> = {
  slotCount: 2,
  cycleSec: 120,
  gapSec: 10,
  maxTrackerErrors: 3,
  validationAttempts: 2,
  maxBrowserErrors: 3,
  autoPassWaitMs: 10_000,
  watchEveryMs: 5_000,
  parkTabs: true,
};

export interface MonitorNotifier {
  send(text: string, url?: string): Promise<unknown>;
  notify(m: BotMessage): Promise<unknown>;
}

export interface MonitorDeps {
  prisma: PrismaClient;
  browser: SlotBrowser;
  notifier: MonitorNotifier;
  config: MonitorConfig;
  log?: (...a: unknown[]) => void;
  saveDebug?: (snap: Snapshot | null, tag: string) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type MonitorState = "RUNNING" | "PAUSED" | "BLOCKED";

interface SlotStats {
  loads: number;
  alerts: number;
  problems: number;
  lastLoadAt: Date | null;
  lastResult: string;
}

export interface PassReport {
  skipped: boolean;
  checked: { slot: number; trackerId: string }[];
}

export class MultiSlotMonitor {
  state: MonitorState = "RUNNING";
  readonly stats = {
    started: new Date(),
    loads: 0,
    lastLoadAt: null as Date | null,
    alerts: 0,
    startedTrackers: 0,
    cycles: 0,
    lastReason: "",
    checks: 0,
    autoPassed: 0,
    loadsSinceCheck: 0,
    loadsBetweenChecks: [] as number[],
    blockedAt: null as Date | null,
  };
  readonly slotStats = new Map<number, SlotStats>();

  private readonly prisma: PrismaClient;
  private readonly browser: SlotBrowser;
  private readonly notifier: MonitorNotifier;
  private readonly cfg: MonitorConfig;
  private readonly log: (...a: unknown[]) => void;
  private readonly saveDebug: (snap: Snapshot | null, tag: string) => Promise<string>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private busy = false; // a pass is running: never two at once
  private urgent = true; // new / re-checked links waiting (checked right away, not at the next cycle)
  private nextCycleAt = 0;
  private lastLoadEnd = 0;
  private browserErrors = 0;
  private stopping = false;
  private wake: (() => void) | null = null;
  private poked = false;
  private readonly unplacedNotified = new Set<string>();

  constructor(deps: MonitorDeps) {
    this.prisma = deps.prisma;
    this.browser = deps.browser;
    this.notifier = deps.notifier;
    this.cfg = deps.config;
    this.log = deps.log ?? ((...a) => console.log(new Date().toISOString(), ...a));
    this.saveDebug = deps.saveDebug ?? (async () => "(not saved)");
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    for (let s = 1; s <= this.cfg.slotCount; s++) this.slotStats.set(s, { loads: 0, alerts: 0, problems: 0, lastLoadAt: null, lastResult: "—" });
  }

  // ---------- control ----------

  /** A tracker was queued for checking (menu): check new links now, not at the next cycle. */
  trackersChanged(): string | undefined {
    this.urgent = true;
    if (this.state === "RUNNING") return void this.poke();
    return this.state === "PAUSED"
      ? "Мониторинг сейчас на паузе (/resume), проверю ссылку после возобновления."
      : "Сейчас Avito просит проверку в Chrome на эмуляторе, проверю ссылку, как только она будет пройдена.";
  }

  pause(): string {
    this.state = "PAUSED";
    return "Пауза. /resume — продолжить.";
  }

  resume(reason = "/resume"): string {
    if (this.state === "RUNNING") return "Уже работает.";
    this.state = "RUNNING";
    this.browserErrors = 0;
    this.urgent = true;
    this.nextCycleAt = 0;
    this.log(`RESUMED: ${reason}`);
    this.poke();
    return "Продолжаю. Следующая проверка сейчас.";
  }

  stop() {
    this.stopping = true;
    this.poke();
  }

  private poke() {
    this.poked = true;
    this.wake?.();
  }

  private waitFor(ms: number): Promise<void> {
    return new Promise<void>((r) => {
      if (this.poked) return (this.poked = false), r();
      const t = setTimeout(() => ((this.wake = null), r()), ms);
      this.wake = () => (clearTimeout(t), (this.wake = null), (this.poked = false), r());
    });
  }

  /** Long-running loop; returns after stop(). */
  async run(): Promise<void> {
    await this.restoreSchedule();
    while (!this.stopping) {
      let waitMs = 24 * 3600 * 1000;
      if (this.state === "RUNNING") {
        try {
          waitMs = await this.tick();
        } catch (e) {
          this.log("monitor error:", (e as Error).message);
          waitMs = 30_000;
        }
      }
      if (!this.stopping) await this.waitFor(waitMs);
    }
  }

  /** After a restart: the next full cycle is due when the oldest ACTIVE check is cycleSec old (a quick restart does not reload every page at once). */
  async restoreSchedule(): Promise<void> {
    const last = await this.prisma.tracker.aggregate({ where: { status: "ACTIVE", slot: { not: null } }, _min: { lastCheckAt: true } });
    this.nextCycleAt = last._min?.lastCheckAt ? last._min.lastCheckAt.getTime() + this.cfg.cycleSec * 1000 : 0;
  }

  /** One step of the schedule: new links first, then a full cycle when it is due. Returns ms to the next step. */
  async tick(): Promise<number> {
    if (this.state !== "RUNNING") return 24 * 3600 * 1000;
    if (this.urgent) {
      this.urgent = false;
      await this.runPass("new");
    }
    if (this.state === "RUNNING" && this.now() >= this.nextCycleAt) {
      this.nextCycleAt = this.now() + this.cfg.cycleSec * 1000;
      await this.runPass("cycle");
    }
    return Math.max(0, this.nextCycleAt - this.now());
  }

  /**
   * Places trackers in slots and checks them one after another.
   * "new" checks only links waiting for validation; "cycle" checks every slot once.
   */
  async runPass(kind: "new" | "cycle"): Promise<PassReport> {
    if (this.busy) return { skipped: true, checked: [] };
    this.busy = true;
    const checked: PassReport["checked"] = [];
    try {
      const bySlot = await this.syncSlots();
      if (kind === "cycle") this.stats.cycles++;
      for (let slot = 1; slot <= this.cfg.slotCount; slot++) {
        if (this.stopping || this.state !== "RUNNING") break;
        const id = bySlot.get(slot);
        if (!id) continue;
        try {
          if (await this.checkSlot(slot, id, kind === "new")) checked.push({ slot, trackerId: id });
        } catch (e) {
          // whatever went wrong with this tracker, the next slot is still checked
          this.log(`slot ${slot}: check failed: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
    return { skipped: false, checked };
  }

  /** Stores slot places (trackers.slot) and returns tracker id per slot. */
  async syncSlots(): Promise<Map<number, string>> {
    const rows = await this.prisma.tracker.findMany({
      where: { OR: [{ status: { not: "DELETED" } }, { slot: { not: null } }] },
      select: { id: true, status: true, slot: true, createdAt: true, name: true },
    });
    const plan = planSlots(rows, this.cfg.slotCount);
    if (plan.changes.length) {
      await this.prisma.$transaction(plan.changes.map((c) => this.prisma.tracker.update({ where: { id: c.id }, data: { slot: c.slot } })));
      for (const c of plan.changes) this.log(c.slot === null ? `tracker ${c.id} left its slot` : `tracker ${c.id} -> slot ${c.slot}`);
    }
    for (const id of plan.unplaced) {
      if (this.unplacedNotified.has(id)) continue;
      this.unplacedNotified.add(id);
      const t = rows.find((r) => r.id === id)!;
      this.log(`tracker ${id}: no free slot (${this.cfg.slotCount} in use)`);
      await this.notifier
        .send(
          `⏳ <b>${escapeHtml(t.name)}</b>: все ${this.cfg.slotCount} слота мониторинга заняты. Поставьте на паузу или удалите другой трекер, тогда начну проверять этот.`,
        )
        .catch(() => {});
    }
    for (const id of this.unplacedNotified) if (!plan.unplaced.includes(id)) this.unplacedNotified.delete(id);
    return plan.bySlot;
  }

  // ---------- one slot ----------

  private async respectGap() {
    if (!this.lastLoadEnd) return;
    const left = this.lastLoadEnd + this.cfg.gapSec * 1000 - this.now();
    if (left > 0) await this.sleep(left);
  }

  /** Returns true when a page was loaded for the tracker. */
  private async checkSlot(slot: number, id: string, onlyNew: boolean): Promise<boolean> {
    // re-read: the user may have paused, deleted or changed it since the list was taken
    const t = await this.prisma.tracker.findUnique({ where: { id } });
    if (!t || t.slot !== slot || !isMonitored(t.status)) return false;
    if (onlyNew && t.status === "ACTIVE") return false;
    await this.respectGap();
    if (this.state !== "RUNNING" || this.stopping) return false;
    const ss = this.slotStats.get(slot)!;
    this.log(`slot ${slot}: ${t.status} ${t.key} «${t.name}»`);
    const category = detectCategory(t.searchUrl);
    if (t.status !== "ACTIVE" || category !== t.category) this.log(`  [TRACKER] Category detected: ${category} (link segment: ${categorySegment(t.searchUrl) ?? "none"})`);

    let snap: Snapshot;
    try {
      snap = await this.browser.load(slot, t.searchUrl, t.catalogLayout as CatalogLayout);
      this.browserErrors = 0;
    } catch (e) {
      const msg = (e as Error).message;
      this.browserErrors++;
      ss.problems++;
      ss.lastResult = `браузер: ${msg}`;
      this.log(`  slot ${slot}: browser problem ${this.browserErrors}/${this.cfg.maxBrowserErrors}: ${msg}`);
      await this.markChecked(t);
      if (this.browserErrors >= this.cfg.maxBrowserErrors) {
        await this.stopAll(`браузер не отвечает: ${msg}`, false, null, slot);
        return true;
      }
      // Chrome as a whole does not answer: not this tracker's fault, only the browser counter above
      if (e instanceof DevtoolsUnavailableError) return true;
      if (t.status === "ACTIVE") await this.trackerFailed(t, `вкладка не открыла страницу: ${msg}`, null);
      else await this.validateSafe(t, null, { kind: "LOAD_ERROR", reason: "страница не открылась" });
      return true;
    } finally {
      this.lastLoadEnd = this.now();
    }
    this.stats.loads++;
    this.stats.loadsSinceCheck++;
    this.stats.lastLoadAt = new Date(this.now());
    ss.loads++;
    ss.lastLoadAt = this.stats.lastLoadAt;
    await this.markChecked(t);

    let a = assessSnapshot(snap);
    if (a.kind === "FIREWALL") {
      if (this.cfg.autoPassWaitMs) await this.sleep(this.cfg.autoPassWaitMs);
      const again = await this.browser.readCurrent(slot, 5_000);
      if (again?.pageState !== "SERP") {
        ss.lastResult = "страница проверки IP";
        await this.stopAll("страница проверки IP", true, again ?? snap, slot);
        return true;
      }
      this.stats.autoPassed++;
      this.log("  check page redirected to results by itself");
      snap = again;
      a = assessSnapshot(again);
    }
    ss.lastResult = a.kind;
    if (a.kind === "OK" || a.kind === "PARSE_ERROR" || a.kind === "UNSUPPORTED_LAYOUT") this.logCatalog(snap, t.catalogLayout);

    try {
      if (t.status === "ACTIVE") await this.monitorActive(t, snap, a, ss);
      else await this.validateSafe(t, snap, a);
    } finally {
      // the page is read: an Avito page left open keeps running its scripts until the next cycle
      if (this.cfg.parkTabs && (this.state as MonitorState) !== "BLOCKED") await this.browser.park?.(slot).catch(() => {});
    }
    return true;
  }

  private markChecked(t: Tracker) {
    return this.prisma.tracker.update({ where: { id: t.id }, data: { lastCheckAt: new Date(this.now()) } }).catch(() => {});
  }

  /** Log only: the layout means nothing to the user and is never sent to Telegram. */
  private logCatalog({ catalog: c }: Snapshot, known: string) {
    const was = known !== "UNKNOWN" && known !== c.layout ? ` (was ${known})` : "";
    this.log(`  [PARSER] Catalog layout detected: ${c.layout}${c.mixed ? ", mixed page" : ""}${was}`);
    this.log(`  [PARSER] Selected parser: ${c.parsers.join(" + ") || "none"}`);
    this.log(`  [PARSER] Cards detected: ${c.cardsDetected}`);
    this.log(`  [PARSER] Valid listings: ${c.validListings}`);
    this.log(`  [PARSER] Duplicates removed: ${c.duplicates}`);
    this.log(`  [PARSER] Parse duration: ${c.durationMs.toFixed(1)}ms`);
  }

  /**
   * Category and layout to store after a page was read successfully; only what changed. Also fills in
   * trackers created before these fields existed. Baseline and history do not depend on either.
   */
  private learned(t: Tracker, snap: Snapshot): { category?: string; catalogLayout?: string } {
    const category = detectCategory(t.searchUrl);
    const { layout } = snap.catalog;
    return {
      ...(category !== t.category ? { category } : {}),
      ...(layout !== "UNKNOWN" && layout !== t.catalogLayout ? { catalogLayout: layout } : {}),
    };
  }

  private async setStatus(t: Tracker, status: string, lastError: string | null = null) {
    await this.prisma.tracker.update({ where: { id: t.id }, data: { status, errorCount: 0, lastError } });
  }

  private async validateSafe(t: Tracker, snap: Snapshot | null, a: Assessment) {
    try {
      await this.validate(t, snap, a);
    } catch (e) {
      // never leave a broken link in VALIDATING: it would be retried forever
      this.log(`  validate ${t.key}: failed -> ERROR: ${(e as Error).message}`);
      await this.setStatus(t, "ERROR", (e as Error).message).catch(() => {});
      await this.notifier.notify(trackerMessages.loadError(t, "внутренняя ошибка, подробности в логе")).catch(() => {});
    }
  }

  /** VALIDATING / BASELINE: decides whether the link may be monitored at all. */
  private async validate(t: Tracker, snap: Snapshot | null, a: Assessment) {
    // unknown cards on a page that never became ready may be a half-drawn page: look once more before refusing
    const transient = a.kind === "LOAD_ERROR" || a.kind === "NOT_SEARCH" || (a.kind === "UNSUPPORTED_LAYOUT" && !!snap?.timedOut);
    if (transient && t.errorCount + 1 < this.cfg.validationAttempts) {
      await this.prisma.tracker.update({ where: { id: t.id }, data: { errorCount: t.errorCount + 1, lastError: a.kind } });
      this.log(`  validate ${t.key}: ${a.kind}, one more try`);
      this.urgent = true; // retried in the next pass, not a whole cycle later
      return;
    }

    const badPrices = a.kind === "OK" ? unreadablePrices(a.cards) : null;
    if (badPrices) a = { kind: "PARSE_ERROR", warnings: [badPrices] };

    const emptyAllowed = t.status === "BASELINE"; // the user pressed "start anyway"
    if (snap && (a.kind === "OK" || (a.kind === "EMPTY" && emptyAllowed))) {
      const cards = a.kind === "OK" ? a.cards : [];
      await this.prisma.tracker.update({ where: { id: t.id }, data: { status: "BASELINE", errorCount: 0, lastError: null, ...this.learned(t, snap) } });
      const outcome = await processSnapshot(this.prisma, { id: t.id, maxPrice: t.maxPrice, baselineAt: null }, cards, snap.capturedAt);
      const saved = outcome.kind === "BASELINE" ? outcome.saved : 0;
      this.stats.startedTrackers++;
      this.log(`  validate ${t.key}: ACTIVE, baseline ${saved} ids (${cards.length} cards)`);
      await this.notifier.notify(trackerMessages.started(t, cards.length)).catch((e) => this.log("telegram send failed:", e?.message));
      return;
    }

    switch (a.kind) {
      case "EMPTY":
        await this.setStatus(t, "DRAFT", "EMPTY");
        this.log(`  validate ${t.key}: empty results -> DRAFT`);
        return void (await this.notifier.notify(trackerMessages.empty(t)).catch(() => {}));
      case "NOT_SEARCH": {
        await this.setStatus(t, "DRAFT", "NOT_SEARCH");
        const base = await this.saveDebug(snap, "not-search");
        this.log(`  validate ${t.key}: not a results page -> DRAFT (${base}.html)`);
        return void (await this.notifier.notify(trackerMessages.notSearch(t)).catch(() => {}));
      }
      case "OFF_SITE":
        await this.setStatus(t, "DRAFT", `OFF_SITE ${a.host}`);
        this.log(`  validate ${t.key}: redirected to ${a.host} -> DRAFT`);
        return void (await this.notifier.notify(trackerMessages.offSite(t, a.host)).catch(() => {}));
      case "LOAD_ERROR":
        await this.setStatus(t, "ERROR", a.reason);
        this.log(`  validate ${t.key}: ${a.reason} -> ERROR`);
        return void (await this.notifier.notify(trackerMessages.loadError(t, a.reason)).catch(() => {}));
      case "UNSUPPORTED_LAYOUT": {
        await this.setStatus(t, "ERROR", "UNSUPPORTED_LAYOUT");
        const base = await this.saveDebug(snap, "unsupported-layout");
        this.log(`  validate ${t.key}: UNSUPPORTED LAYOUT -> ERROR. ${a.warnings.join("; ")} (${base}.html)`);
        return void (await this.notifier.notify(trackerMessages.unsupportedLayout(t)).catch(() => {}));
      }
      case "PARSE_ERROR": {
        await this.setStatus(t, "ERROR", "PARSE_ERROR");
        const base = await this.saveDebug(snap, "parse-error");
        this.log(`  validate ${t.key}: PARSE ERROR -> ERROR. ${a.warnings.slice(0, 5).join("; ")} (${base}.html)`);
        return void (await this.notifier.notify(badPrices ? trackerMessages.unreadablePrices(t) : trackerMessages.parseError(t)).catch(() => {}));
      }
    }
  }

  /** Consecutive problems of one ACTIVE tracker; after maxTrackerErrors it goes to ERROR, the others are untouched. */
  private async trackerFailed(t: Tracker, reason: string, snap: Snapshot | null) {
    const n = t.errorCount + 1;
    const ss = this.slotStats.get(t.slot!);
    if (ss) ss.problems++;
    this.log(`  ${t.key}: problem ${n}/${this.cfg.maxTrackerErrors}: ${reason}`);
    if (n < this.cfg.maxTrackerErrors) {
      await this.prisma.tracker.update({ where: { id: t.id }, data: { errorCount: n, lastError: reason } });
      return;
    }
    await this.setStatus(t, "ERROR", reason);
    const base = await this.saveDebug(snap, "tracker-error");
    this.log(`  ${t.key}: -> ERROR (${base}.html)`);
    await this.notifier.notify(trackerMessages.stopped(t, `${reason} (${this.cfg.maxTrackerErrors} раза подряд)`)).catch(() => {});
  }

  /** ACTIVE: the existing compare + notify path (dedup by tracker id + listing id, unchanged). */
  private async monitorActive(t: Tracker, snap: Snapshot, a: Assessment, ss: SlotStats) {
    switch (a.kind) {
      case "OFF_SITE":
        return this.trackerFailed(t, `переадресация на ${a.host}`, snap);
      case "LOAD_ERROR":
        return this.trackerFailed(t, a.reason, snap);
      case "NOT_SEARCH":
        return this.trackerFailed(t, "нет блока выдачи", snap);
      case "UNSUPPORTED_LAYOUT":
      case "PARSE_ERROR":
        this.log(`  ${t.key}: parser warnings: ${a.warnings.slice(0, 5).join("; ")}`);
        return this.trackerFailed(t, "карточки не читаются, возможно, изменилась вёрстка", snap);
      case "FIREWALL":
        return; // handled before
      case "EMPTY":
        if (t.errorCount) await this.prisma.tracker.update({ where: { id: t.id }, data: { errorCount: 0, lastError: null } });
        return this.log(`  ${t.key}: empty result page — nothing to do`);
    }
    const changes = { ...(t.errorCount ? { errorCount: 0, lastError: null } : {}), ...this.learned(t, snap) };
    if (Object.keys(changes).length) await this.prisma.tracker.update({ where: { id: t.id }, data: changes });
    if (a.warnings.length) this.log(`  ${t.key}: parser warnings:`, a.warnings.join("; "));

    const now = snap.capturedAt;
    const outcome = await processSnapshot(this.prisma, t, a.cards, now);
    const tm = snap.timings;
    const timing = `ready=${tm.readyMs}ms read=${tm.readMs}ms cards=${a.cards.length} loadsSinceCheck=${this.stats.loadsSinceCheck}`;
    if (outcome.kind === "BASELINE") return this.log(`  ${t.key}: BASELINE saved ${outcome.saved} ids (${timing})`);
    if (outcome.kind === "REBASELINE") {
      this.log(`  ${t.key}: all ${outcome.saved} cards unknown -> stale baseline refreshed without alerts (${timing})`);
      await this.notifier
        .send(
          `♻️ <b>${escapeHtml(t.name)}</b>: давно не проверялся, все ${outcome.saved} объявлений на странице новые. Запомнил их без уведомлений, дальше пришлю только свежие.`,
        )
        .catch(() => {});
      return;
    }

    this.log(`  [MONITOR] New listings: ${outcome.candidates.length}`);
    this.log(`  ${t.key}: ok, new=${outcome.candidates.length} (${timing})`);
    for (const c of outcome.candidates) {
      if (c.classification.kind !== "ALERT") {
        this.log(`    new ${c.card.externalId} skipped: ${c.classification.kind} (${c.card.priceRaw})`);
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
        this.cfg.displayTz,
      );
      try {
        await this.notifier.send(text, c.card.url);
        this.stats.alerts++;
        ss.alerts++;
        await this.prisma.trackerMatch.update({ where: { id: c.matchId }, data: { processingStatus: "ALERTED" } });
        this.log(`    ALERT ${c.card.externalId} ${c.card.price} ₽ pos ${c.card.position}`);
      } catch (e) {
        // not retried blindly: Telegram may have accepted it (ТЗ: SEND_UNKNOWN)
        await this.prisma.trackerMatch.update({ where: { id: c.matchId }, data: { processingStatus: "SEND_UNKNOWN" } });
        this.log(`    alert send failed for ${c.card.externalId}:`, (e as Error).message);
      }
    }
  }

  // ---------- whole-browser stop / check page ----------

  private async stopAll(reason: string, isFirewall: boolean, snap: Snapshot | null, slot: number) {
    this.state = "BLOCKED";
    this.stats.lastReason = reason;
    this.stats.blockedAt = new Date(this.now());
    if (isFirewall) {
      this.stats.checks++;
      this.stats.loadsBetweenChecks.push(this.stats.loadsSinceCheck);
      this.stats.loadsSinceCheck = 0;
    }
    const base = await this.saveDebug(snap, isFirewall ? "check" : "blocked");
    this.log(`STOPPED (slot ${slot}): ${reason}. saved ${base}.html`);
    const text = isFirewall
      ? [
          `⛔ <b>Avito просит проверку</b> («Доступ ограничен: проблема с IP»).`,
          "",
          "Пройдите её <b>в Chrome на эмуляторе</b>. После прохождения я продолжу сам. /resume — если не продолжил.",
          "",
          `Загрузок до проверки: ${this.stats.loadsBetweenChecks.at(-1)}`,
        ].join("\n")
      : [`⛔ <b>Мониторинг остановлен</b>`, `Причина: ${escapeHtml(reason)}`, "", "Посмотрите Chrome на эмуляторе, затем /resume."].join("\n");
    await this.notifier.send(text).catch((e) => this.log("telegram send failed:", e?.message));
    if (isFirewall) void this.watchForPassedCheck(slot);
  }

  /** No reloads: only re-reads the tab that shows the check page. */
  private async watchForPassedCheck(slot: number) {
    while (!this.stopping && this.state === "BLOCKED") {
      await this.sleep(this.cfg.watchEveryMs);
      if (this.state !== "BLOCKED") return;
      const snap = await this.browser.readCurrent(slot, 3_000);
      if (snap?.pageState === "SERP" && snap.result.status !== "NO_SERP") {
        const minutes = Math.round((this.now() - (this.stats.blockedAt?.getTime() ?? this.now())) / 60000);
        this.resume("check passed");
        await this.notifier.send(`✅ Проверка пройдена (через ~${minutes} мин), продолжаю мониторинг.`).catch(() => {});
        return;
      }
    }
  }

  // ---------- /status ----------

  async statusText(): Promise<string> {
    const fmt = (d: Date | null) => d?.toLocaleTimeString("ru-RU", { timeZone: this.cfg.displayTz }) ?? "—";
    const counts = await this.prisma.tracker.groupBy({ by: ["status"], where: { status: { not: "DELETED" } }, _count: true });
    const placed = await this.prisma.tracker.findMany({ where: { slot: { not: null } }, orderBy: { slot: "asc" } });
    const tabs = this.browser.tabs();
    const slotLines = [];
    for (let s = 1; s <= this.cfg.slotCount; s++) {
      const t = placed.find((p) => p.slot === s);
      const ss = this.slotStats.get(s)!;
      slotLines.push(
        t
          ? `Слот ${s}: «${t.name}» ${t.status}, проверка ${fmt(t.lastCheckAt)}, загрузок ${ss.loads}, алертов ${ss.alerts}, сбоев подряд ${t.errorCount}${tabs[s] ? "" : ", вкладка не открыта"}`
          : `Слот ${s}: свободен`,
      );
    }
    return [
      `Состояние: ${this.state}${this.state === "BLOCKED" ? ` (${this.stats.lastReason}, с ${fmt(this.stats.blockedAt)})` : ""}`,
      `Трекеры: ${counts.map((c) => `${c.status} ${c._count}`).join(", ") || "нет"}`,
      ...slotLines,
      `Android, один Chrome, ${this.cfg.slotCount} вкладки; полный цикл каждые ${this.cfg.cycleSec} с, пауза между загрузками ${this.cfg.gapSec} с · работает с ${fmt(this.stats.started)}`,
      `Циклов: ${this.stats.cycles}, загрузок страниц: ${this.stats.loads}, последняя: ${fmt(this.stats.lastLoadAt)}`,
      `Алертов: ${this.stats.alerts}, запущено трекеров: ${this.stats.startedTrackers}`,
      `Проверок (вручную): ${this.stats.checks}, прошли сами: ${this.stats.autoPassed}`,
      `Загрузок между проверками: ${this.stats.loadsBetweenChecks.join(", ") || "—"}; с последней: ${this.stats.loadsSinceCheck}`,
    ].join("\n");
  }
}

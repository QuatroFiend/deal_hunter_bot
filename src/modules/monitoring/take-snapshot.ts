import { activatePage, CdpPage, closePage, listPages, samePage, type CdpTarget } from "../../infrastructure/android/chrome-cdp.js";
import type { CatalogLayout } from "../../marketplaces/avito/catalog/layout-detector.js";
import { parseCatalogPage, type CatalogParse } from "../../marketplaces/avito/catalog/parser-router.js";
import { detectPageState, type PageState } from "../../marketplaces/avito/page-state.js";
import { ALLOWED_HOSTS, FIREWALL, MOBILE_SEARCH } from "../../marketplaces/avito/selectors.js";

export interface Snapshot extends CatalogParse {
  capturedAt: Date;
  tabId: string;
  pageUrl: string;
  html: string;
  pageState: PageState;
  timings: { findTabMs: number; readyMs: number; readMs: number };
  /** Page was still not showing results or the check page when the wait ran out. */
  timedOut: boolean;
  /** document finished loading (readyState is not "loading") when it was read */
  docLoaded: boolean;
}

export interface TakeSnapshotOptions {
  cdpPort: number;
  searchUrl: string;
  /** how long to wait for the cards (or the IP check page) to appear */
  readyTimeoutMs?: number;
  /** how long to wait for the tab opened by `am start` to show up in DevTools */
  findTabTimeoutMs?: number;
  /** close older tabs with the same search URL (each `am start` opens a new one) */
  closeDuplicates?: boolean;
  /** reload the found tab first (auto-refresh in the monitoring loop, no new tabs) */
  reload?: boolean;
  /**
   * Open searchUrl in the work tab (Page.navigate), whatever that tab shows now: one tab serves
   * every tracker, links come from the database. Takes precedence over `reload`.
   */
  navigate?: boolean;
  /** no navigation: read whatever the work tab shows (e.g. while the IP check is open) */
  anyTab?: boolean;
  /**
   * Work in exactly this tab (CDP target id): the multi-tab monitor keeps one tab per search slot.
   * Throws SlotTabGoneError when the tab was closed; the caller opens a new one.
   */
  tabId?: string;
  /** card layout this search had before: its parser is tried first */
  knownLayout?: CatalogLayout;
}

export class SlotTabGoneError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs in the page: "SERP" | "FIREWALL" | "LOADING".
 * Avito streams the HTML: while readyState is "loading" the list is cut off mid-card
 * (seen: 19 cards, the last one without a link, then 30 half a second later).
 */
const OLD_DOC_MARK = "__dealHunterOldDocument";
const READY_PROBE = `(() => {
  if (window.${OLD_DOC_MARK}) return "LOADING"; // reload has not replaced the document yet
  if (document.querySelector(${JSON.stringify(FIREWALL.form)}) || document.title.includes(${JSON.stringify(FIREWALL.titleText)})) return "FIREWALL";
  if (document.readyState === "loading") return "LOADING";
  const cards = document.querySelectorAll(${JSON.stringify(`${MOBILE_SEARCH.list} ${MOBILE_SEARCH.card}`)});
  const links = document.querySelectorAll(${JSON.stringify(`${MOBILE_SEARCH.list} ${MOBILE_SEARCH.card} ${MOBILE_SEARCH.link}`)});
  if (cards.length > 0 && links.length === cards.length) return "SERP";
  if (cards.length === 0 && document.querySelector(${JSON.stringify(MOBILE_SEARCH.serp)})) return "SERP"; // empty results
  return "LOADING";
})()`;

/** Pure part: HTML -> page state + parsed cards. */
export function analyzeSnapshotHtml(html: string, knownLayout?: CatalogLayout): { pageState: PageState } & CatalogParse {
  return { pageState: detectPageState(html), ...parseCatalogPage(html, knownLayout) };
}

/** The tab the monitor works in: an Avito tab (newest first), else any page tab. */
export function pickWorkTab(pages: CdpTarget[]): CdpTarget | undefined {
  const onAvito = pages.find((t) => {
    try {
      return ALLOWED_HOSTS.has(new URL(t.url).hostname);
    } catch {
      return false;
    }
  });
  return onAvito ?? pages[0];
}

async function findTab(
  port: number,
  searchUrl: string,
  timeoutMs: number,
  anyTab = false,
  tabId?: string,
): Promise<{ tab: CdpTarget; others: CdpTarget[] }> {
  if (tabId) {
    const tab = (await listPages(port)).find((t) => t.id === tabId);
    if (!tab) throw new SlotTabGoneError(`tab ${tabId} is closed`);
    return { tab, others: [] };
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pages = await listPages(port);
    const matching = pages.filter((t) => samePage(t.url, searchUrl));
    if (matching.length) return { tab: matching[0], others: matching.slice(1) };
    const work = anyTab ? pickWorkTab(pages) : undefined;
    if (work) return { tab: work, others: [] };
    if (Date.now() > deadline) throw new Error(anyTab ? "no open tab in Chrome" : "search tab not found in Chrome (is the URL opened?)");
    await sleep(300);
  }
}

/**
 * Snapshot of the search page that is open in Chrome on the device:
 * finds the newest tab with this URL, waits until cards (or the check page) are rendered,
 * reads the full DOM over CDP and parses it. Reloads only when `reload` is set.
 */
export async function takeSnapshot(opts: TakeSnapshotOptions): Promise<Snapshot> {
  const t0 = Date.now();
  const { tab, others } = await findTab(opts.cdpPort, opts.searchUrl, opts.findTabTimeoutMs ?? 10_000, opts.navigate || opts.anyTab, opts.tabId);
  const tFound = Date.now();

  if (opts.closeDuplicates) for (const o of others) await closePage(opts.cdpPort, o.id);

  const page = await CdpPage.connect(tab.webSocketDebuggerUrl);
  try {
    if (opts.navigate || opts.reload) {
      // Android Chrome freezes background tabs: bring ours to front before loading
      await activatePage(opts.cdpPort, tab.id);
      await page.evaluate(`window.${OLD_DOC_MARK} = true`, 5_000).catch(() => {}); // e.g. chrome:// pages
      if (opts.navigate) {
        const r = await page.send<{ errorText?: string }>("Page.navigate", { url: opts.searchUrl }, 15_000);
        if (r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
      } else {
        await page.send("Page.reload", {}, 10_000);
      }
    }
    const deadline = Date.now() + (opts.readyTimeoutMs ?? 20_000);
    let timedOut = true;
    while (Date.now() < deadline) {
      // during navigation the context can be replaced: treat errors as "still loading"
      const state = await page.evaluate<string>(READY_PROBE, 5_000).catch(() => "LOADING");
      if (state !== "LOADING") {
        timedOut = false;
        break;
      }
      await sleep(500);
    }
    const tReady = Date.now();

    const { html, href, loaded } = await page.evaluate<{ html: string; href: string; loaded: boolean }>(
      `({ html: "<!DOCTYPE html>" + document.documentElement.outerHTML, href: location.href, loaded: !window.${OLD_DOC_MARK} && document.readyState !== "loading" })`,
      30_000,
    );
    const tRead = Date.now();

    return {
      capturedAt: new Date(),
      tabId: tab.id,
      pageUrl: href,
      html,
      ...analyzeSnapshotHtml(html, opts.knownLayout),
      timings: { findTabMs: tFound - t0, readyMs: tReady - tFound, readMs: tRead - tReady },
      timedOut,
      docLoaded: loaded,
    };
  } finally {
    page.close();
  }
}

import { activatePage, CdpPage, closePage, listPages, samePage, type CdpTarget } from "../../infrastructure/android/chrome-cdp.js";
import { parseMobileSearchPage } from "../../marketplaces/avito/mobile-search-parser.js";
import { detectPageState, type PageState } from "../../marketplaces/avito/page-state.js";
import type { SearchPageResult } from "../../marketplaces/avito/search-parser.js";
import { FIREWALL, MOBILE_SEARCH } from "../../marketplaces/avito/selectors.js";

export interface Snapshot {
  capturedAt: Date;
  tabId: string;
  pageUrl: string;
  html: string;
  pageState: PageState;
  result: SearchPageResult;
  timings: { findTabMs: number; readyMs: number; readMs: number };
  /** Page was still not showing results or the check page when the wait ran out. */
  timedOut: boolean;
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
}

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
export function analyzeSnapshotHtml(html: string): { pageState: PageState; result: SearchPageResult } {
  return { pageState: detectPageState(html), result: parseMobileSearchPage(html) };
}

async function findTab(port: number, searchUrl: string, timeoutMs: number): Promise<{ tab: CdpTarget; others: CdpTarget[] }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const matching = (await listPages(port)).filter((t) => samePage(t.url, searchUrl));
    if (matching.length) return { tab: matching[0], others: matching.slice(1) };
    if (Date.now() > deadline) throw new Error("search tab not found in Chrome (is the URL opened?)");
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
  const { tab, others } = await findTab(opts.cdpPort, opts.searchUrl, opts.findTabTimeoutMs ?? 10_000);
  const tFound = Date.now();

  if (opts.closeDuplicates) for (const o of others) await closePage(opts.cdpPort, o.id);

  const page = await CdpPage.connect(tab.webSocketDebuggerUrl);
  try {
    if (opts.reload) {
      // Android Chrome freezes background tabs: bring ours to front before reloading
      await activatePage(opts.cdpPort, tab.id);
      await page.evaluate(`window.${OLD_DOC_MARK} = true`, 5_000);
      await page.send("Page.reload", {}, 10_000);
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

    const { html, href } = await page.evaluate<{ html: string; href: string }>(
      `({ html: "<!DOCTYPE html>" + document.documentElement.outerHTML, href: location.href })`,
      30_000,
    );
    const tRead = Date.now();

    return {
      capturedAt: new Date(),
      tabId: tab.id,
      pageUrl: href,
      html,
      ...analyzeSnapshotHtml(html),
      timings: { findTabMs: tFound - t0, readyMs: tReady - tFound, readMs: tRead - tReady },
      timedOut,
    };
  } finally {
    page.close();
  }
}

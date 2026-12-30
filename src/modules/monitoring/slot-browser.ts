import { CdpPage, DevtoolsUnavailableError, listPages, newPage, type CdpTarget } from "../../infrastructure/android/chrome-cdp.js";
import type { CatalogLayout } from "../../marketplaces/avito/catalog/layout-detector.js";
import { pickWorkTab, SlotTabGoneError, takeSnapshot, type Snapshot } from "./take-snapshot.js";

/** Browser side of the multi-tab monitor: one tab per search slot, all in the same Chrome. */
export interface SlotBrowser {
  /** opens the link in the slot's own tab and reads the page (knownLayout: the parser to try first) */
  load(slot: number, url: string, knownLayout?: CatalogLayout): Promise<Snapshot>;
  /** reads what the slot's tab shows now, without loading anything (IP check page) */
  readCurrent(slot: number, readyTimeoutMs: number): Promise<Snapshot | null>;
  /** CDP tab id per slot, for /status and logs */
  tabs(): Record<number, string>;
  /** puts the slot's tab on an empty page between checks (no scripts running in the background) */
  park?(slot: number): Promise<void>;
}

export const PARKED_URL = "about:blank";

export interface CdpSlotBrowserOptions {
  cdpPort: number;
  readyTimeoutMs?: number;
  /** called before each page load (Android: wake the screen, a sleeping emulator stops rendering) */
  beforeLoad?: () => Promise<void>;
  /** opens a new tab when DevTools /json/new is refused (Android: am start opens one) */
  openTabFallback?: () => Promise<void>;
  /** DevTools does not answer: bring Chrome back (Android: adb forward, am start, wait); one retry follows */
  recover?: () => Promise<void>;
  /**
   * URL patterns of listing photos not to load in catalog tabs (MONITOR_BLOCK_CATALOG_IMAGES=1); empty = load everything.
   * Only for tabs opened with load(); a tab opened any other way is never restricted.
   */
  blockPhotoUrls?: string[];
  log?: (...a: unknown[]) => void;
}

export { DevtoolsUnavailableError };

export class CdpSlotBrowser implements SlotBrowser {
  private readonly tabBySlot = new Map<number, string>();

  /**
   * Slot -> DevTools connection that keeps photos off in the slot's tab. It lives from before the page is opened
   * until the tab is parked (not only until the page is read: lazy photos would start loading right after).
   * Closing it brings back normal loading, so nothing outlives a crash or a lost connection.
   */
  private readonly photoBlocks = new Map<number, CdpPage>();

  constructor(private readonly opts: CdpSlotBrowserOptions) {}

  tabs(): Record<number, string> {
    return Object.fromEntries(this.tabBySlot);
  }

  /** The slot's tab: the one it used before, else a free tab of this Chrome (after a restart), else a new one. */
  async tabFor(slot: number): Promise<string> {
    const pages = await listPages(this.opts.cdpPort);
    const known = this.tabBySlot.get(slot);
    if (known && pages.some((p) => p.id === known)) return known;
    this.tabBySlot.delete(slot);
    const taken = new Set(this.tabBySlot.values());
    const free = pages.filter((p) => !taken.has(p.id));
    const tab = pickWorkTab(free) ?? (await this.openTab(pages));
    this.tabBySlot.set(slot, tab.id);
    return tab.id;
  }

  private async openTab(before: CdpTarget[]): Promise<CdpTarget> {
    try {
      return await newPage(this.opts.cdpPort);
    } catch (e) {
      if (!this.opts.openTabFallback) throw e;
      await this.opts.openTabFallback();
      const known = new Set([...before.map((p) => p.id), ...this.tabBySlot.values()]);
      for (let i = 0; i < 50; i++) {
        const fresh = (await listPages(this.opts.cdpPort)).find((p) => !known.has(p.id));
        if (fresh) return fresh;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error("could not open a tab for the slot");
    }
  }

  async load(slot: number, url: string, knownLayout?: CatalogLayout): Promise<Snapshot> {
    await this.opts.beforeLoad?.();
    let tabId: string;
    try {
      tabId = await this.tabFor(slot);
    } catch (e) {
      if (!(e instanceof DevtoolsUnavailableError) || !this.opts.recover) throw e;
      await this.opts.recover();
      this.tabBySlot.clear(); // Chrome may have been restarted: old tab ids are gone
      tabId = await this.tabFor(slot);
    }
    try {
      await this.blockPhotos(slot, tabId);
      const snap = await takeSnapshot({ cdpPort: this.opts.cdpPort, searchUrl: url, navigate: true, tabId, knownLayout, readyTimeoutMs: this.opts.readyTimeoutMs });
      // the IP check page, or anything else that is not a catalog, is shown the normal way
      if (snap.pageState !== "SERP") this.allowPhotos(slot);
      return snap;
    } catch (e) {
      this.allowPhotos(slot);
      this.tabBySlot.delete(slot); // closed or broken tab: the next load takes a fresh one
      if (e instanceof SlotTabGoneError) throw new Error(`slot ${slot}: ${e.message}`);
      throw e;
    }
  }

  /** Set up anew for every load, so it also holds after a lost connection, a replaced tab or a Chrome restart. */
  private async blockPhotos(slot: number, tabId: string): Promise<void> {
    if (!this.opts.blockPhotoUrls?.length) return;
    const previous = this.photoBlocks.get(slot);
    this.photoBlocks.delete(slot);
    let page: CdpPage | undefined;
    try {
      const tab = (await listPages(this.opts.cdpPort)).find((p) => p.id === tabId);
      if (!tab) return; // takeSnapshot reports the closed tab
      page = await CdpPage.connect(tab.webSocketDebuggerUrl, 5_000);
      await page.blockUrls(this.opts.blockPhotoUrls);
      this.photoBlocks.set(slot, page);
    } catch (e) {
      page?.close();
      // photos cost resources, a missed check costs listings: go on with the normal loading
      this.opts.log?.(`slot ${slot}: photos not blocked for this load: ${(e as Error).message}`);
    } finally {
      previous?.close();
    }
  }

  private allowPhotos(slot: number): void {
    this.photoBlocks.get(slot)?.close();
    this.photoBlocks.delete(slot);
  }

  /** Slots whose tab loads no photos right now. */
  photosBlocked(): number[] {
    return [...this.photoBlocks].filter(([, p]) => p.isOpen).map(([slot]) => slot);
  }

  async park(slot: number): Promise<void> {
    try {
      const tabId = this.tabBySlot.get(slot);
      if (!tabId) return;
      const tab = (await listPages(this.opts.cdpPort)).find((p) => p.id === tabId);
      if (!tab) return;
      const page = await CdpPage.connect(tab.webSocketDebuggerUrl, 5_000);
      try {
        await page.send("Page.navigate", { url: PARKED_URL }, 5_000);
      } finally {
        page.close();
      }
    } finally {
      this.allowPhotos(slot); // after the catalog is gone
    }
  }

  async readCurrent(slot: number, readyTimeoutMs: number): Promise<Snapshot | null> {
    const tabId = this.tabBySlot.get(slot);
    if (!tabId) return null;
    return takeSnapshot({ cdpPort: this.opts.cdpPort, searchUrl: "https://www.avito.ru/", tabId, readyTimeoutMs }).catch(() => null);
  }
}

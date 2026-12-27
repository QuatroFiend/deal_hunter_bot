import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import type { SearchCard, SearchPageResult } from "../search-parser.js";
import { MOBILE_SEARCH } from "../selectors.js";
import { readListingUrl, type CatalogParser } from "./card-reader.js";
import { gridCatalogParser } from "./grid.parser.js";
import { detectCardLayout, detectCatalogLayout, type CatalogLayout, type KnownLayout } from "./layout-detector.js";
import { richCatalogParser } from "./rich.parser.js";

const PARSERS: Record<KnownLayout, CatalogParser> = { GRID: gridCatalogParser, RICH: richCatalogParser };

/** How the page was read: for the log and trackers.catalog_layout, never for the user. */
export interface CatalogInfo {
  layout: CatalogLayout;
  mixed: boolean;
  parsers: string[];
  cardsDetected: number;
  validListings: number;
  duplicates: number;
  durationMs: number;
}

export interface CatalogParse {
  result: SearchPageResult;
  catalog: CatalogInfo;
}

interface ReadAll {
  cards: SearchCard[];
  warnings: string[];
  duplicates: number;
  parsers: Set<string>;
}

/** Positions run across all `items/list` blocks in page order. */
function readAll($: CheerioAPI, nodes: AnyNode[], pick: (node: AnyNode) => CatalogParser): ReadAll {
  const out: ReadAll = { cards: [], warnings: [], duplicates: 0, parsers: new Set() };
  const seen = new Set<string>();
  nodes.forEach((node, i) => {
    const parser = pick(node);
    const r = parser.read($(node));
    if (!r.ok) return void out.warnings.push(`#${i + 1}: ${r.reason}`);
    if (seen.has(r.card.externalId)) return void out.duplicates++;
    seen.add(r.card.externalId);
    out.parsers.add(parser.name);
    out.cards.push({ ...r.card, position: i + 1 });
  });
  return out;
}

/**
 * Parses the MOBILE search page (Chrome on Android) into the same contract as the desktop parser.
 * `known` is the layout the tracker's page had before: its parser goes first, and only when some card
 * does not fit it, the layout is detected again from the cards. The category plays no part here.
 * Promo widgets (`new-item`) are not cards and are skipped.
 */
export function parseCatalogPage(html: string, known: CatalogLayout = "UNKNOWN"): CatalogParse {
  const t0 = performance.now();
  const $ = cheerio.load(html);
  const nodes = $(`${MOBILE_SEARCH.list} ${MOBILE_SEARCH.card}`).toArray();
  const done = (result: SearchPageResult, layout: CatalogLayout = "UNKNOWN", read?: ReadAll, mixed = false): CatalogParse => ({
    result,
    catalog: {
      layout,
      mixed,
      parsers: [...(read?.parsers ?? [])],
      cardsDetected: nodes.length,
      validListings: read?.cards.length ?? 0,
      duplicates: read?.duplicates ?? 0,
      durationMs: performance.now() - t0,
    },
  });

  if ($(MOBILE_SEARCH.serp).length === 0) return done({ status: "NO_SERP", warnings: [] });
  if (nodes.length === 0) {
    // links to listings but no known card: a layout we cannot read, not an empty result
    const scope = $(MOBILE_SEARCH.list).length > 0 ? MOBILE_SEARCH.list : MOBILE_SEARCH.serp; // the list marker itself may be gone
    const links = $(`${scope} a[href]`).filter((_, a) => readListingUrl($(a).attr("href")!).ok && $(a).closest(MOBILE_SEARCH.promo).length === 0).length;
    if (links === 0) return done({ status: "EMPTY", warnings: [] });
    return done({ status: "UNSUPPORTED_LAYOUT", warnings: [`unknown card layout: ${links} listing links, 0 known cards`] });
  }

  if (known !== "UNKNOWN") {
    const read = readAll($, nodes, () => PARSERS[known]);
    if (read.warnings.length === 0) return done({ status: "OK", cards: read.cards, warnings: [] }, known, read);
  }

  const { layout, mixed } = detectCatalogLayout($, nodes);
  if (layout === "UNKNOWN") {
    return done({ status: "UNSUPPORTED_LAYOUT", warnings: [`unknown card layout: ${nodes.length} cards, none with a known set of markers`] });
  }
  const read = readAll($, nodes, (node) => {
    const own = detectCardLayout($(node));
    return PARSERS[own === "UNKNOWN" ? layout : own];
  });
  // more than half of the cards unreadable -> selectors are probably broken
  const status = read.warnings.length > nodes.length / 2 ? "BROKEN" : "OK";
  return done({ status, cards: read.cards, warnings: read.warnings }, layout, read, mixed);
}

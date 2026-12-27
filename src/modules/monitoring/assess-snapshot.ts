import type { PageState } from "../../marketplaces/avito/page-state.js";
import type { SearchCard, SearchPageResult } from "../../marketplaces/avito/search-parser.js";
import { ALLOWED_HOSTS } from "../../marketplaces/avito/selectors.js";

export type Assessment =
  | { kind: "OK"; cards: SearchCard[]; warnings: string[] } // results with cards
  | { kind: "EMPTY" } // valid results page, no cards (filters too strict?)
  | { kind: "FIREWALL" } // Avito IP check: stop everything
  | { kind: "OFF_SITE"; host: string } // redirected away from Avito
  | { kind: "LOAD_ERROR"; reason: string } // page did not finish loading
  | { kind: "NOT_SEARCH" } // loaded, but it is not a results page (wrong link or unknown layout)
  | { kind: "UNSUPPORTED_LAYOUT"; warnings: string[] } // listings found, but in no layout we have a parser for
  | { kind: "PARSE_ERROR"; warnings: string[] }; // known layout, but the required fields cannot be read

export interface SnapshotLike {
  pageUrl: string;
  pageState: PageState;
  timedOut: boolean;
  docLoaded?: boolean;
  result: SearchPageResult;
}

/** One decision table for a loaded search page, shared by validation of new trackers and the regular cycle. */
export function assessSnapshot(snap: SnapshotLike): Assessment {
  if (snap.pageState === "FIREWALL") return { kind: "FIREWALL" };
  let host = "?";
  try {
    host = new URL(snap.pageUrl).hostname;
  } catch {
    /* keep "?" */
  }
  if (!ALLOWED_HOSTS.has(host)) return { kind: "OFF_SITE", host };
  const r = snap.result;
  const notSearch = snap.pageState === "UNKNOWN" || r.status === "NO_SERP";
  // a fully loaded page without results, or with cards we do not know, never becomes "ready": that is not a slow page
  if (snap.timedOut && !((notSearch || r.status === "UNSUPPORTED_LAYOUT") && snap.docLoaded)) return { kind: "LOAD_ERROR", reason: "страница не догрузилась" };
  if (notSearch) return { kind: "NOT_SEARCH" };
  if (r.status === "UNSUPPORTED_LAYOUT") return { kind: "UNSUPPORTED_LAYOUT", warnings: r.warnings };
  if (r.status === "BROKEN") return { kind: "PARSE_ERROR", warnings: r.warnings };
  if (r.status === "EMPTY") return { kind: "EMPTY" };
  return { kind: "OK", cards: r.cards, warnings: r.warnings };
}

/**
 * Before a NEW tracker starts: can the prices be compared with the limit? Id, title and url are already
 * required by the parsers. A listing without a price ("Цена не указана", "Бесплатно") is normal; an empty
 * price or an amount in another format ("от 500 ₽", "35 000 ₽ в месяц") is not. When more than half of the
 * listings are like that, the tracker would look alive and stay silent. No minimum number of listings.
 * Returns the reason, or null when the listings are fine.
 */
export function unreadablePrices(cards: SearchCard[]): string | null {
  const bad = cards.filter((c) => c.price === null && (!c.priceRaw || /\d/.test(c.priceRaw)));
  if (bad.length <= cards.length / 2) return null;
  return `price not readable in ${bad.length} of ${cards.length} listings, e.g. ${JSON.stringify(bad[0].priceRaw)}`;
}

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
  | { kind: "PARSE_ERROR"; warnings: string[] }; // results found but cards unreadable (layout change)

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
  // a fully loaded page without results never becomes "ready": that is a wrong link, not a slow one
  if (snap.timedOut && !(notSearch && snap.docLoaded)) return { kind: "LOAD_ERROR", reason: "страница не догрузилась" };
  if (notSearch) return { kind: "NOT_SEARCH" };
  if (r.status === "BROKEN") return { kind: "PARSE_ERROR", warnings: r.warnings };
  if (r.status === "EMPTY") return { kind: "EMPTY" };
  return { kind: "OK", cards: r.cards, warnings: r.warnings };
}

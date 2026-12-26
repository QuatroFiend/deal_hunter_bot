import type { Cheerio, CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { CARD_LAYOUTS, MOBILE_SEARCH } from "../selectors.js";

export type KnownLayout = keyof typeof CARD_LAYOUTS;
export type CatalogLayout = KnownLayout | "UNKNOWN";
export type CardNode = Cheerio<AnyNode>;

const has = (card: CardNode, selector: string) => card.find(selector).length > 0;
const hasAnyOf = (card: CardNode, layout: KnownLayout) => has(card, CARD_LAYOUTS[layout].title) || has(card, CARD_LAYOUTS[layout].price);

/** Title / price markers of both layouts in one card: which value is the right one cannot be told. */
export const isAmbiguousCard = (card: CardNode) => hasAnyOf(card, "GRID") && hasAnyOf(card, "RICH");

/** Layout of one card: the full set (title, price and link) of one layout and nothing of the other. */
export function detectCardLayout(card: CardNode): CatalogLayout {
  if (isAmbiguousCard(card) || !has(card, MOBILE_SEARCH.link)) return "UNKNOWN";
  for (const layout of ["GRID", "RICH"] as const) {
    if (has(card, CARD_LAYOUTS[layout].title) && has(card, CARD_LAYOUTS[layout].price)) return layout;
  }
  return "UNKNOWN";
}

export interface LayoutDetection {
  /** layout of most recognised cards; UNKNOWN when no card has a full set of markers */
  layout: CatalogLayout;
  /** both layouts on one page: each card has to be read by its own parser */
  mixed: boolean;
}

export function detectCatalogLayout($: CheerioAPI, nodes: AnyNode[]): LayoutDetection {
  const count: Record<CatalogLayout, number> = { GRID: 0, RICH: 0, UNKNOWN: 0 };
  for (const n of nodes) count[detectCardLayout($(n))]++;
  const layout = count.RICH > count.GRID ? "RICH" : count.GRID > 0 ? "GRID" : "UNKNOWN";
  return { layout, mixed: count.GRID > 0 && count.RICH > 0 };
}

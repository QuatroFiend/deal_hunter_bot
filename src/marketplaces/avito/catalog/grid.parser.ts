import { CARD_LAYOUTS } from "../selectors.js";
import { readCard, type CatalogParser } from "./card-reader.js";

/** *Grid cards (seen on phones). */
export const gridCatalogParser: CatalogParser = {
  name: "GridCatalogParser",
  layout: "GRID",
  read: (card) => readCard(card, CARD_LAYOUTS.GRID),
};

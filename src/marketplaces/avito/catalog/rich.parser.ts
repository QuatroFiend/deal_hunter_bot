import { CARD_LAYOUTS } from "../selectors.js";
import { readCard, type CatalogParser } from "./card-reader.js";

/** *Rich cards (seen on cars). The monthly credit payment has its own marker and is never read as the price. */
export const richCatalogParser: CatalogParser = {
  name: "RichCatalogParser",
  layout: "RICH",
  read: (card) => readCard(card, CARD_LAYOUTS.RICH),
};

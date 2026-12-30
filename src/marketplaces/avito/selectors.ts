/** Selector registry (ТЗ, приложение А). Change selectors here only. */
export const SEARCH = {
  serp: '[data-marker="catalog-serp"]',
  // direct children only: blocks outside / nested recommendations are ignored
  card: '[data-marker="item"]',
  title: '[data-marker="item-title"]',
  price: '[data-marker="item-price"]',
  date: '[data-marker="item-date"]',
} as const;

/**
 * Mobile layout (Chrome on Android, seen 20.12.2026). The results are split into several
 * `items/list` blocks separated by banners; the "Новые - за те же деньги" widget uses
 * `new-item` cards and is deliberately NOT read (it is a promo block, not the search results).
 *
 * Two card layouts: "Grid" (phones) puts an `item` inside `item-wrapper(<id>)`; "Rich" (cars,
 * seen 26.12.2026) has only the wrapper, and its link carries no data-marker-id.
 */
export const MOBILE_SEARCH = {
  serp: '[data-marker="items"]',
  list: '[data-marker="items/list"]',
  // an `item`, or a wrapper that has no `item` inside (never both for one listing)
  card: ':is([data-marker="item"], [data-marker^="item-wrapper("]:not(:has([data-marker="item"])))',
  promo: '[data-marker="new-item"]',
  link: '[data-marker="item/link"]',
} as const;

export interface CardMarkers {
  title: string;
  /** the current price only; `oldPrice…` and `monthlyPaymentContainerRich` are separate markers */
  price: string;
  // the rest is missing on some cards, which is normal
  date: string;
  location: string;
  specifications?: string;
}

/** Texts inside a card, per layout. Location is one of two markers, whichever the card has. */
export const CARD_LAYOUTS: Record<"GRID" | "RICH", CardMarkers> = {
  GRID: {
    title: '[data-marker="titleLabelGrid"]',
    price: '[data-marker="priceLabelGrid"]',
    date: '[data-marker="sortTimeGrid"]',
    location: '[data-marker="geoReferenceLeftLabel"], [data-marker="addressLabel"]',
  },
  RICH: {
    title: '[data-marker="titleLabelRich"]',
    price: '[data-marker="priceLabelRich"]',
    date: '[data-marker="dateLabelRich"]',
    location: '[data-marker="geoReferenceLeftLabel"], [data-marker="addressLabel"]',
    specifications: '[data-marker="specificationsLabelRich"]',
  },
};

/**
 * Listing photos: c60.img.avito.st, 50.img.avito.st, ... (seen 20.12. and 30.12.2026). Icons, styles and
 * scripts come from www.avito.st / www.avito.ru and must not match.
 */
export const LISTING_PHOTO_URLS = ["*://*.img.avito.st/*"];

export const AVITO_ORIGIN = "https://www.avito.ru";
export const ALLOWED_HOSTS = new Set(["www.avito.ru", "avito.ru", "m.avito.ru"]);

/** Avito "Доступ ограничен: проблема с IP" page (rate limit by IP, manual check). Seen 06.12.2026. */
export const FIREWALL = {
  form: "form.js-firewall-form",
  titleText: "Доступ ограничен",
} as const;

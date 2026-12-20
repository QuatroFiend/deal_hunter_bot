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
 */
export const MOBILE_SEARCH = {
  serp: '[data-marker="items"]',
  list: '[data-marker="items/list"]',
  card: '[data-marker="item"]',
  link: '[data-marker="item/link"]',
  title: '[data-marker="titleLabelGrid"]',
  price: '[data-marker="priceLabelGrid"]',
  date: '[data-marker="sortTimeGrid"]',
} as const;

export const AVITO_ORIGIN = "https://www.avito.ru";
export const ALLOWED_HOSTS = new Set(["www.avito.ru", "avito.ru", "m.avito.ru"]);

/** Avito "Доступ ограничен: проблема с IP" page (rate limit by IP, manual check). Seen 06.12.2026. */
export const FIREWALL = {
  form: "form.js-firewall-form",
  titleText: "Доступ ограничен",
} as const;

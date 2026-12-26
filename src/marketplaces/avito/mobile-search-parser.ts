import * as cheerio from "cheerio";
import { ALLOWED_HOSTS, AVITO_ORIGIN, MOBILE_SEARCH } from "./selectors.js";
import { parseRubPrice } from "./price.js";
import type { SearchCard, SearchPageResult } from "./search-parser.js";

const ID_FROM_PATH = /_(\d+)\/?$/;
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

function isListingHref(href: string): boolean {
  try {
    return ID_FROM_PATH.test(new URL(href, AVITO_ORIGIN).pathname);
  } catch {
    return false;
  }
}

/**
 * Parses the MOBILE search page (Chrome on Android). Same result contract as the desktop
 * parser, so snapshot-store / classify work unchanged. Positions run across all `items/list`
 * blocks in page order; promo widgets (`new-item`) are skipped.
 */
export function parseMobileSearchPage(html: string): SearchPageResult {
  const $ = cheerio.load(html);
  const warnings: string[] = [];
  if ($(MOBILE_SEARCH.serp).length === 0) return { status: "NO_SERP", warnings };

  const nodes = $(`${MOBILE_SEARCH.list} ${MOBILE_SEARCH.card}`).toArray();
  if (nodes.length === 0) {
    // links to listings but no known card: a layout we cannot read, not an empty result
    const listingLinks = $(`${MOBILE_SEARCH.list} a[href]`).filter((_, a) => isListingHref($(a).attr("href")!)).length;
    if (listingLinks === 0) return { status: "EMPTY", warnings };
    warnings.push(`unknown card layout: ${listingLinks} listing links, 0 known cards`);
    return { status: "BROKEN", cards: [], warnings };
  }

  const cards: SearchCard[] = [];
  const seen = new Set<string>();

  nodes.forEach((node, i) => {
    const position = i + 1;
    const card = $(node);
    const linkEl = card.find(MOBILE_SEARCH.link).first();
    const href = linkEl.attr("href");
    if (!href) return warnings.push(`#${position}: no item link`);

    let url: URL;
    try {
      url = new URL(href, AVITO_ORIGIN);
    } catch {
      return warnings.push(`#${position}: bad href`);
    }
    if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) {
      return warnings.push(`#${position}: foreign host ${url.hostname}`);
    }

    const fromUrl = ID_FROM_PATH.exec(url.pathname)?.[1];
    const fromAttr = linkEl.attr("data-marker-id");
    if (fromAttr && !/^\d+$/.test(fromAttr)) return warnings.push(`#${position}: bad data-marker-id`);
    if (fromAttr && fromUrl && fromAttr !== fromUrl) {
      return warnings.push(`#${position}: ID conflict ${fromAttr} vs ${fromUrl}`);
    }
    const externalId = fromAttr ?? fromUrl;
    if (!externalId) return warnings.push(`#${position}: no ID`);
    if (seen.has(externalId)) return warnings.push(`#${position}: duplicate ID ${externalId}`);
    seen.add(externalId);

    const title = clean(card.find(MOBILE_SEARCH.title).first().text());
    if (!title) return warnings.push(`#${position}: no title`);
    const priceText = card.find(MOBILE_SEARCH.price).first().text();
    const priceRaw = priceText ? clean(priceText) : null;
    const timeText = card.find(MOBILE_SEARCH.date).first().text();

    cards.push({
      externalId,
      url: `https://www.avito.ru${url.pathname}`, // m.avito.ru and www share ids; store one canonical form
      title,
      priceRaw,
      price: parseRubPrice(priceRaw),
      timeRaw: timeText ? clean(timeText) : null,
      position,
    });
  });

  if (cards.length < nodes.length / 2) return { status: "BROKEN", cards, warnings };
  return { status: "OK", cards, warnings };
}

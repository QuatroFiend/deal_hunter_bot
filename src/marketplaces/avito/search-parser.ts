import * as cheerio from "cheerio";
import { ALLOWED_HOSTS, AVITO_ORIGIN, SEARCH } from "./selectors.js";
import { parseRubPrice } from "./price.js";

export interface SearchCard {
  externalId: string; // always a string
  url: string; // absolute, without query/hash
  title: string;
  priceRaw: string | null;
  price: number | null; // null = unknown format, must not be alerted
  timeRaw: string | null; // "1 час назад" — diagnostic only
  position: number; // 1-based position on the page
  // mobile cards, present only when the card shows them
  specifications?: string; // "Бензин 1.4 (94 л.с.), механика, передний, седан"
  location?: string;
}

export type SearchPageResult =
  | { status: "OK"; cards: SearchCard[]; warnings: string[] }
  | { status: "EMPTY"; warnings: string[] } // serp found, no cards
  | { status: "NO_SERP"; warnings: string[] } // layout change, captcha, block…
  | { status: "UNSUPPORTED_LAYOUT"; warnings: string[] } // listings are there, but no card has a known set of markers
  | { status: "BROKEN"; cards: SearchCard[]; warnings: string[] }; // known layout, most cards invalid

const ID_FROM_PATH = /_(\d+)\/?$/;
const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function parseSearchPage(html: string): SearchPageResult {
  const $ = cheerio.load(html);
  const serp = $(SEARCH.serp).first();
  const warnings: string[] = [];
  if (serp.length === 0) return { status: "NO_SERP", warnings };

  const nodes = serp.children(SEARCH.card).toArray();
  if (nodes.length === 0) return { status: "EMPTY", warnings };

  const cards: SearchCard[] = [];
  const seen = new Set<string>();

  nodes.forEach((node, i) => {
    const position = i + 1;
    const card = $(node);
    const titleEl = card.find(SEARCH.title).first();
    const linkEl = titleEl.is("a") ? titleEl : titleEl.find("a").first();
    const href = linkEl.attr("href");
    if (!href) return warnings.push(`#${position}: no title link`);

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
    const fromAttr = card.attr("data-item-id");
    if (fromAttr && !/^\d+$/.test(fromAttr)) return warnings.push(`#${position}: bad data-item-id`);
    if (fromAttr && fromUrl && fromAttr !== fromUrl) {
      return warnings.push(`#${position}: ID conflict ${fromAttr} vs ${fromUrl}`);
    }
    const externalId = fromAttr ?? fromUrl;
    if (!externalId) return warnings.push(`#${position}: no ID`);
    if (seen.has(externalId)) return warnings.push(`#${position}: duplicate ID ${externalId}`);
    seen.add(externalId);

    const priceText = card.find(SEARCH.price).first().text();
    const priceRaw = priceText ? clean(priceText) : null;
    const timeText = card.find(SEARCH.date).first().text();

    cards.push({
      externalId,
      url: `${url.origin}${url.pathname}`,
      title: clean(titleEl.text()),
      priceRaw,
      price: parseRubPrice(priceRaw),
      timeRaw: timeText ? clean(timeText) : null,
      position,
    });
  });

  // more than half of the cards unreadable -> selectors are probably broken
  if (cards.length < nodes.length / 2) return { status: "BROKEN", cards, warnings };
  return { status: "OK", cards, warnings };
}

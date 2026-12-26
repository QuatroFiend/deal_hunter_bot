import { ALLOWED_HOSTS, AVITO_ORIGIN, MOBILE_SEARCH, type CardMarkers } from "../selectors.js";
import { parseRubPrice } from "../price.js";
import type { SearchCard } from "../search-parser.js";
import { isAmbiguousCard, type CardNode, type KnownLayout } from "./layout-detector.js";

export type CardFields = Omit<SearchCard, "position">;
export type CardRead = { ok: true; card: CardFields } | { ok: false; reason: string };

/** Reads one card and never looks outside it. */
export interface CatalogParser {
  name: string;
  layout: KnownLayout;
  read(card: CardNode): CardRead;
}

const ID_FROM_PATH = /_(\d+)\/?$/;
const ID_FROM_WRAPPER = /^item-wrapper\((\d+)\)$/;
const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const fail = (reason: string): CardRead => ({ ok: false, reason });

/** Id, link and https + Avito host checks of a listing link. */
export function readListingUrl(href: string): { ok: true; id: string; url: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(href, AVITO_ORIGIN);
  } catch {
    return { ok: false, reason: "bad href" };
  }
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) return { ok: false, reason: `foreign host ${url.hostname}` };
  const id = ID_FROM_PATH.exec(url.pathname)?.[1];
  if (!id) return { ok: false, reason: "no ID" };
  return { ok: true, id, url: `${AVITO_ORIGIN}${url.pathname}` }; // m.avito.ru and www share ids; store one canonical form
}

/** The part both layouts share: link and id checks, title, price, optional date / location / specifications. */
export function readCard(card: CardNode, markers: CardMarkers): CardRead {
  if (isAmbiguousCard(card)) return fail("markers of both layouts in one card");
  const text = (selector: string) => clean(card.find(selector).first().text());

  const link = card.find(MOBILE_SEARCH.link).first();
  const href = link.attr("href");
  if (!href) return fail("no item link");
  const listing = readListingUrl(href);
  if (!listing.ok) return listing;
  // the page repeats the id in markers: a different one means the link belongs to another card
  const markerIds = [link.attr("data-marker-id"), ID_FROM_WRAPPER.exec(card.attr("data-marker") ?? "")?.[1]];
  const other = markerIds.find((id) => id && id !== listing.id);
  if (other) return fail(`ID conflict ${other} vs ${listing.id}`);

  const title = text(markers.title);
  if (!title) return fail("no title");
  const priceRaw = text(markers.price) || null;
  const specifications = markers.specifications && text(markers.specifications);
  const location = text(markers.location);
  return {
    ok: true,
    card: {
      externalId: listing.id,
      url: listing.url,
      title,
      priceRaw,
      price: parseRubPrice(priceRaw),
      timeRaw: text(markers.date) || null,
      ...(specifications ? { specifications } : {}),
      ...(location ? { location } : {}),
    },
  };
}

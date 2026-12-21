import { withRequiredSearchParams } from "../../marketplaces/avito/search-url.js";
import { ALLOWED_HOSTS } from "../../marketplaces/avito/selectors.js";
import { rub } from "../notifications/alert-format.js";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_PRICE_LIMIT = 100_000_000;

/**
 * Takes whatever the user pasted (a bare link or text with a link inside, e.g. from "Поделиться")
 * and returns the Avito SEARCH url with presentationType=serp&s=104 applied.
 */
export function parseAvitoSearchUrl(text: string): Parsed<string> {
  const match = /https?:\/\/[^\s<>"']+/i.exec(text) ?? /(?:^|\s)((?:www\.|m\.)?avito\.ru\/[^\s<>"']+)/i.exec(text);
  if (!match) return { ok: false, error: "Не вижу ссылки. Пришлите ссылку на поиск Avito (начинается с https://www.avito.ru/…)." };
  const raw = (match[1] ?? match[0]).trim().replace(/[).,;]+$/, "");
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, error: "Ссылка не читается. Скопируйте её из адресной строки ещё раз." };
  }
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return { ok: false, error: `Это не Avito (${url.hostname}). Нужна ссылка на avito.ru.` };
  url.hostname = "www.avito.ru"; // the monitor always opens the www host
  url.protocol = "https:";
  url.hash = "";
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return { ok: false, error: "Это главная страница Avito. Откройте нужный поиск с фильтрами и пришлите ссылку на него." };
  if (/_\d{6,}$/.test(segments.at(-1)!)) {
    return { ok: false, error: "Это ссылка на одно объявление. Нужна ссылка на страницу поиска (список объявлений с фильтрами)." };
  }
  return { ok: true, value: withRequiredSearchParams(url.toString()) };
}

/** "30000", "30 000", "30 000 ₽", "30к", "30k", "30 тыс", "1,5 млн" -> integer RUB. */
export function parseMaxPrice(text: string): Parsed<number> {
  const t = text.toLowerCase().replace(/[\s  ]+/g, "").replace(/₽|руб\.?|р\.?$/g, "").replace(",", ".");
  const m = /^(\d+(?:\.\d+)?)(к|k|тыс\.?|т|млн|m)?$/.exec(t);
  if (!m) return { ok: false, error: "Не понял цену. Напишите число, например 30000 или 30к." };
  const mult = !m[2] ? 1 : /^(млн|m)$/.test(m[2]) ? 1_000_000 : 1_000;
  const value = Math.round(Number(m[1]) * mult);
  if (!Number.isSafeInteger(value) || value <= 0) return { ok: false, error: "Цена должна быть больше нуля." };
  if (value > MAX_PRICE_LIMIT) return { ok: false, error: `Слишком большая цена (максимум ${rub(MAX_PRICE_LIMIT)}).` };
  return { ok: true, value };
}

/**
 * Upper price the user already set in the Avito filters, to offer as the limit (the user confirms it):
 *   1) price slug in the path: ".../do-30tr-ASgB..." (до 30 тыс.), "do-2mln"
 *   2) else exactly one {"from":…,"to":N} range inside the base64 filter params
 *      (more than one range = could be year / mileage, so nothing is guessed).
 */
export function priceLimitFromUrl(searchUrl: string): number | null {
  const url = new URL(searchUrl);
  const segments = url.pathname.split("/").filter(Boolean);
  for (const s of segments) {
    const m = /^do-(\d+(?:\.\d+)?)(tr|mln)(?:-|$)/.exec(s);
    if (m) return Math.round(Number(m[1]) * (m[2] === "mln" ? 1_000_000 : 1_000));
  }
  const ranges = new Set<number>();
  for (const part of [...segments.flatMap((s) => s.split("-")), ...url.searchParams.values()]) {
    if (part.length < 16) continue;
    const decoded = Buffer.from(part.replace(/~/g, "+"), "base64url").toString("latin1");
    for (const m of decoded.matchAll(/\{"from":\d+,"to":(\d+)\}/g)) ranges.add(Number(m[1]));
  }
  if (ranges.size !== 1) return null;
  const value = [...ranges][0];
  return value > 0 && value <= MAX_PRICE_LIMIT ? value : null;
}

/** Readable default name from the search url: the text query, else the last plain category slug. */
export function suggestTrackerName(searchUrl: string, maxPrice: number): string {
  const url = new URL(searchUrl);
  const q = url.searchParams.get("q")?.trim();
  let base = q;
  if (!base) {
    const slug = url.pathname
      .split("/")
      .filter(Boolean)
      .slice(1) // first segment is the city / region
      .reverse()
      .find((s) => /^[a-z_]+$/.test(s));
    base = slug ? slug.replace(/_/g, " ") : "Поиск Avito";
  }
  base = base.charAt(0).toUpperCase() + base.slice(1);
  return `${base.slice(0, 60)} до ${rub(maxPrice)}`;
}

/** Stable code-side key for a tracker created from Telegram. */
export function newTrackerKey(now = new Date()): string {
  return `tg-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

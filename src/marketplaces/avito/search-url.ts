import { ALLOWED_HOSTS } from "./selectors.js";

/**
 * Query params every monitoring URL MUST carry (agreed 20.12.2026):
 *   presentationType=serp — plain results list (the layout the parsers read)
 *   s=104                 — sort by date, newest first; without it new listings
 *                           are mixed into the relevance order and get missed
 * Use withRequiredSearchParams() when building dynamic tracker URLs.
 */
export const REQUIRED_SEARCH_PARAMS = {
  presentationType: "serp",
  s: "104",
} as const;

/** Returns the URL with the required params set (overrides other values, keeps everything else). */
export function withRequiredSearchParams(raw: string): string {
  const url = new URL(raw);
  if (!ALLOWED_HOSTS.has(url.hostname)) throw new Error(`not an Avito URL: ${url.hostname}`);
  for (const [k, v] of Object.entries(REQUIRED_SEARCH_PARAMS)) url.searchParams.set(k, v);
  return url.toString();
}

export function hasRequiredSearchParams(raw: string): boolean {
  const params = new URL(raw).searchParams;
  return Object.entries(REQUIRED_SEARCH_PARAMS).every(([k, v]) => params.get(k) === v);
}

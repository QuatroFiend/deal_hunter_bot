import * as cheerio from "cheerio";
import { FIREWALL, MOBILE_SEARCH, SEARCH } from "./selectors.js";

export type PageState = "SERP" | "FIREWALL" | "UNKNOWN";

/** Decide by CONTENT, not HTTP status: a 429 response may still end on a normal results page. */
export function detectPageState(html: string): PageState {
  const $ = cheerio.load(html);
  if ($(`${SEARCH.serp}`).length > 0 || $(MOBILE_SEARCH.serp).length > 0) return "SERP";
  if ($(FIREWALL.form).length > 0 || $("title").text().includes(FIREWALL.titleText)) return "FIREWALL";
  return "UNKNOWN";
}

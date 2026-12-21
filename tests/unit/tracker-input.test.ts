import { describe, expect, it } from "vitest";
import { hasRequiredSearchParams } from "../../src/marketplaces/avito/search-url.js";
import { ANDROID_PILOT_TRACKER } from "../../src/pilot/tracker-config.js";
import { parseAvitoSearchUrl, parseMaxPrice, priceLimitFromUrl, suggestTrackerName } from "../../src/modules/trackers/tracker-input.js";

describe("parseAvitoSearchUrl", () => {
  it("adds required params and keeps filters", () => {
    const r = parseAvitoSearchUrl("https://www.avito.ru/moskva/telefony/mobilnye_telefony/apple?f=ABC&s=1");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(hasRequiredSearchParams(r.value)).toBe(true);
    expect(new URL(r.value).searchParams.get("f")).toBe("ABC");
  });

  it("finds the link inside shared text and normalizes the host", () => {
    const r = parseAvitoSearchUrl("Смотри: m.avito.ru/moskva/velosipedy?q=trek.");
    expect(r.ok && new URL(r.value).hostname).toBe("www.avito.ru");
    expect(r.ok && new URL(r.value).searchParams.get("q")).toBe("trek");
  });

  it("rejects other sites, the home page and single listings", () => {
    expect(parseAvitoSearchUrl("https://example.com/x").ok).toBe(false);
    expect(parseAvitoSearchUrl("https://www.avito.ru/").ok).toBe(false);
    expect(parseAvitoSearchUrl("https://www.avito.ru/moskva/telefony/iphone_15_pro_4123456789").ok).toBe(false);
    expect(parseAvitoSearchUrl("просто текст").ok).toBe(false);
  });
});

describe("parseMaxPrice", () => {
  it.each([
    ["30000", 30000],
    ["30 000 ₽", 30000],
    ["30к", 30000],
    ["30k", 30000],
    ["1,5 млн", 1500000],
    ["45 тыс", 45000],
    ["25000 руб", 25000],
  ])("%s -> %d", (input, expected) => {
    expect(parseMaxPrice(input)).toEqual({ ok: true, value: expected });
  });

  it("rejects garbage and zero", () => {
    expect(parseMaxPrice("дёшево").ok).toBe(false);
    expect(parseMaxPrice("0").ok).toBe(false);
    expect(parseMaxPrice("-5").ok).toBe(false);
  });
});

describe("suggestTrackerName", () => {
  it("uses the text query", () => {
    expect(suggestTrackerName("https://www.avito.ru/moskva?q=iphone+15+pro", 30000)).toBe("Iphone 15 pro до 30 000 ₽");
  });
  it("falls back to the last plain category slug", () => {
    expect(suggestTrackerName("https://www.avito.ru/all/telefony/mobilnye_telefony/apple/do-30tr-ASgBA", 30000)).toBe("Apple до 30 000 ₽");
  });
});

describe("priceLimitFromUrl", () => {
  it("reads the price slug (do-30tr)", () => {
    expect(priceLimitFromUrl(ANDROID_PILOT_TRACKER.searchUrl)).toBe(30000);
    expect(priceLimitFromUrl("https://www.avito.ru/moskva/avtomobili/do-1.5mln-ASgB")).toBe(1500000);
  });
  it("reads a single {from,to} range from the base64 filter", () => {
    const f = Buffer.from('xx{"from":0,"to":45000}').toString("base64url");
    expect(priceLimitFromUrl(`https://www.avito.ru/moskva/telefony?f=${f}`)).toBe(45000);
  });
  it("guesses nothing when there is no range or several ranges", () => {
    expect(priceLimitFromUrl("https://www.avito.ru/moskva/telefony?q=iphone")).toBeNull();
    const f = Buffer.from('{"from":2015,"to":2020}..{"from":0,"to":900000}').toString("base64url");
    expect(priceLimitFromUrl(`https://www.avito.ru/moskva/avtomobili?f=${f}`)).toBeNull();
  });
});

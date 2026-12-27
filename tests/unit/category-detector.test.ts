import { describe, expect, it } from "vitest";
import { categorySegment, detectCategory } from "../../src/marketplaces/avito/category-detector.js";
import { parseAvitoSearchUrl } from "../../src/modules/trackers/tracker-input.js";

describe("detectCategory", () => {
  it.each([
    ["https://www.avito.ru/all/telefony/mobilnye_telefony/apple/do-30tr-ASgBAgEC?s=104", "PHONES"],
    ["https://www.avito.ru/moskva/telefony", "PHONES"],
    ["https://www.avito.ru/moskva/telefony/?q=avtomobili", "PHONES"],
    ["https://www.avito.ru/vladimirskaya_oblast/avtomobili/chevrolet/lacetti-ASgBAgIC?context=H4s", "CARS"],
    ["https://www.avito.ru/all/Avtomobili/audi", "CARS"],
    ["https://www.avito.ru/moskva/noutbuki/macbook", "LAPTOPS"],
    ["https://www.avito.ru/all/noutbuki/", "LAPTOPS"],
    ["https://www.avito.ru/all/tovary_dlya_kompyutera/sumki_dlya_noutbukov", "UNKNOWN"],
    ["https://www.avito.ru/kazan/planshety_i_elektronnye_knigi/planshety", "UNKNOWN"],
    ["https://www.avito.ru/moskva/kvartiry/prodam", "UNKNOWN"],
    ["https://www.avito.ru/moskva?q=telefony", "UNKNOWN"], // text query, not a category
    ["https://www.avito.ru/all/aksessuary/chehly_dlya_telefony", "UNKNOWN"], // part of a segment
    ["https://www.avito.ru/all/constructor", "UNKNOWN"],
    ["https://www.avito.ru/", "UNKNOWN"],
    ["not a url", "UNKNOWN"],
  ])("%s -> %s", (url, category) => expect(detectCategory(url)).toBe(category));

  it.each([
    ["https://www.avito.ru/moskva/noutbuki/macbook?s=104", "noutbuki"],
    ["https://www.avito.ru/tula/kvartiry-ASgBAgICAUSSA8YQ?s=104", "kvartiry"],
    ["https://www.avito.ru/moskva?q=divan", null],
    ["not a url", null],
  ])("category part of %s is %s", (url, segment) => expect(categorySegment(url)).toBe(segment));

  it("the user's filters stay in the link", () => {
    const r = parseAvitoSearchUrl("https://www.avito.ru/all/avtomobili/audi/tt-ASgBAgIC?f=ABC~D&radius=200&context=H4s");
    if (!r.ok) throw new Error(r.error);
    const u = new URL(r.value);
    expect(u.pathname).toBe("/all/avtomobili/audi/tt-ASgBAgIC");
    expect([u.searchParams.get("f"), u.searchParams.get("radius"), u.searchParams.get("context")]).toEqual(["ABC~D", "200", "H4s"]);
  });
});

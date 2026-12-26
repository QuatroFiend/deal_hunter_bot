import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assessSnapshot } from "../../src/modules/monitoring/assess-snapshot.js";
import { analyzeSnapshotHtml } from "../../src/modules/monitoring/take-snapshot.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const URL_OK = "https://www.avito.ru/moskva/telefony?s=104&presentationType=serp";
const EMPTY_MOBILE = '<html><body><div data-marker="items"><div data-marker="items/list"></div></div></body></html>';

const snap = (html: string, extra: Partial<{ pageUrl: string; timedOut: boolean; docLoaded: boolean }> = {}) => ({
  pageUrl: URL_OK,
  timedOut: false,
  docLoaded: true,
  ...analyzeSnapshotHtml(html),
  ...extra,
});

describe("assessSnapshot — decision table for a loaded search page", () => {
  it("results with cards -> OK (baseline + ACTIVE)", () => {
    const a = assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html")));
    expect(a.kind).toBe("OK");
    if (a.kind === "OK") expect(a.cards).toHaveLength(10);
  });

  it("valid but empty results -> EMPTY (not an invalid link)", () => {
    expect(assessSnapshot(snap(EMPTY_MOBILE)).kind).toBe("EMPTY");
  });

  it("results in an unknown card layout -> PARSE_ERROR, not EMPTY", () => {
    const html = fixture("avito-mobile-cars-trimmed.html").replace(/item-wrapper\(/g, "future-card(");
    expect(assessSnapshot(snap(html)).kind).toBe("PARSE_ERROR");
  });

  it("IP check page -> FIREWALL", () => {
    expect(assessSnapshot(snap(fixture("avito-firewall.html"))).kind).toBe("FIREWALL");
  });

  it("redirect away from Avito -> OFF_SITE", () => {
    expect(assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html"), { pageUrl: "https://evil.example/x" }))).toEqual({
      kind: "OFF_SITE",
      host: "evil.example",
    });
  });

  it("page still loading when the wait ran out -> LOAD_ERROR", () => {
    expect(assessSnapshot(snap(fixture("avito-mobile-search-trimmed.html"), { timedOut: true })).kind).toBe("LOAD_ERROR");
    expect(assessSnapshot(snap(fixture("avito-no-serp.html"), { timedOut: true, docLoaded: false })).kind).toBe("LOAD_ERROR");
  });

  it("fully loaded page without results (item page, home page) -> NOT_SEARCH", () => {
    expect(assessSnapshot(snap(fixture("avito-no-serp.html"), { timedOut: true, docLoaded: true })).kind).toBe("NOT_SEARCH");
  });

  it("most cards unreadable -> PARSE_ERROR", () => {
    const broken = fixture("avito-mobile-search-trimmed.html").replace(/data-marker="item\/link"/g, 'data-marker="x"');
    expect(assessSnapshot(snap(broken)).kind).toBe("PARSE_ERROR");
  });
});

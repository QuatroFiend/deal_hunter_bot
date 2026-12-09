import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectPageState } from "../../src/marketplaces/avito/page-state.js";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

describe("detectPageState", () => {
  it("results page", () => expect(detectPageState(fixture("avito-search-trimmed.html"))).toBe("SERP"));
  it("empty results page is still SERP", () => expect(detectPageState(fixture("avito-search-empty.html"))).toBe("SERP"));
  it("IP restriction page", () => expect(detectPageState(fixture("avito-firewall.html"))).toBe("FIREWALL"));
  it("anything else", () => expect(detectPageState(fixture("avito-no-serp.html"))).toBe("UNKNOWN"));
});

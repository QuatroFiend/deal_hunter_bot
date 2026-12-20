import { describe, expect, it } from "vitest";
import { hasRequiredSearchParams, withRequiredSearchParams } from "../../src/marketplaces/avito/search-url.js";
import { ANDROID_PILOT_TRACKER } from "../../src/pilot/tracker-config.js";

describe("required search params (sort by date)", () => {
  it("adds presentationType=serp and s=104, keeps other params", () => {
    const url = withRequiredSearchParams("https://www.avito.ru/all/telefony?f=ABC&radius=0");
    const p = new URL(url).searchParams;
    expect(p.get("presentationType")).toBe("serp");
    expect(p.get("s")).toBe("104");
    expect(p.get("f")).toBe("ABC");
    expect(hasRequiredSearchParams(url)).toBe(true);
  });

  it("overrides a different sort", () => {
    expect(new URL(withRequiredSearchParams("https://www.avito.ru/all?s=1")).searchParams.get("s")).toBe("104");
  });

  it("rejects foreign hosts", () => {
    expect(() => withRequiredSearchParams("https://example.com/?s=1")).toThrow();
  });

  it("android pilot tracker URL already has them", () => {
    expect(hasRequiredSearchParams(ANDROID_PILOT_TRACKER.searchUrl)).toBe(true);
  });
});

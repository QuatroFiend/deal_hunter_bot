import { describe, expect, it, vi } from "vitest";
import { blockCatalogImages } from "../../src/config/env.js";

describe("MONITOR_BLOCK_CATALOG_IMAGES", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["0", false],
    ["1", true],
    [" 1 ", true],
  ])("%j -> %s", (value, expected) => {
    expect(blockCatalogImages({ MONITOR_BLOCK_CATALOG_IMAGES: value })).toBe(expected);
  });

  it("an unknown value keeps the normal loading and is reported", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(blockCatalogImages({ MONITOR_BLOCK_CATALOG_IMAGES: "yes" })).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

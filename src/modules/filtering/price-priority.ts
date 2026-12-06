export type PriceLevel = "STANDARD" | "INTERESTING" | "HOT" | "SUPER_HOT";

/** Proposed thresholds (ТЗ FR-10), still to be confirmed. */
export const PRIORITY_THRESHOLDS = { interesting: 10, hot: 20, superHot: 30 } as const;

/** D = (Pmax − P) / Pmax × 100. Returns null when price is above the limit. */
export function pricePriority(maxPrice: number, price: number): { level: PriceLevel; d: number } | null {
  if (!(maxPrice > 0) || !(price > 0)) return null;
  const d = ((maxPrice - price) / maxPrice) * 100; // compare unrounded
  if (d < 0) return null;
  const t = PRIORITY_THRESHOLDS;
  const level: PriceLevel = d >= t.superHot ? "SUPER_HOT" : d >= t.hot ? "HOT" : d >= t.interesting ? "INTERESTING" : "STANDARD";
  return { level, d };
}

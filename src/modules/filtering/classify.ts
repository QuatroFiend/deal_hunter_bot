import { pricePriority, type PriceLevel } from "./price-priority.js";

export type Classification =
  | { kind: "ALERT"; level: PriceLevel; d: number }
  | { kind: "PRICE_UNKNOWN" }
  | { kind: "PRICE_ABOVE_LIMIT" };

/** Backend pre-filter for a NEW id (ТЗ FR-09): unknown price never alerts, above limit is excluded. */
export function classifyCandidate(price: number | null, maxPrice: number): Classification {
  if (price === null) return { kind: "PRICE_UNKNOWN" };
  const p = pricePriority(maxPrice, price);
  if (!p) return { kind: "PRICE_ABOVE_LIMIT" };
  return { kind: "ALERT", ...p };
}

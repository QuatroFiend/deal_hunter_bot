/**
 * Parses a visible catalog price like "28 500 ₽" into an integer RUB.
 * Any other format (no price, "от …", ranges, monthly payments) -> null.
 */
export function parseRubPrice(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const text = raw.replace(/[\s   ]+/g, " ").trim();
  const m = /^(\d{1,3}(?: \d{3})+|\d+) ?₽$/.exec(text);
  if (!m) return null;
  const value = Number(m[1].replace(/ /g, ""));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

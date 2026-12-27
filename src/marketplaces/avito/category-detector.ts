/**
 * What the tracker looks for. Decided by the link only; says nothing about the card layout and never
 * decides whether a catalog can be monitored: UNKNOWN is monitored like any other when its cards are read.
 */
export type TrackerCategory = "PHONES" | "CARS" | "LAPTOPS" | "UNKNOWN";

const BY_SEGMENT: Record<string, Exclude<TrackerCategory, "UNKNOWN">> = {
  telefony: "PHONES",
  avtomobili: "CARS",
  noutbuki: "LAPTOPS",
};

/** Whole path segments only: "chehly_dlya_telefonov" or "?q=telefony" is not a phone search. */
export function detectCategory(searchUrl: string): TrackerCategory {
  let segments: string[];
  try {
    segments = new URL(searchUrl).pathname.toLowerCase().split("/");
  } catch {
    return "UNKNOWN";
  }
  for (const s of segments) if (Object.hasOwn(BY_SEGMENT, s)) return BY_SEGMENT[s];
  return "UNKNOWN";
}

/**
 * Category part of the link as Avito wrote it ("planshety"): the segment after the region, without the
 * filter code. For logs only; trackers.searchUrl keeps the whole link, so it is not stored separately.
 */
export function categorySegment(searchUrl: string): string | null {
  try {
    const segment = new URL(searchUrl).pathname.split("/").filter(Boolean)[1];
    return segment?.replace(/-ASgB.*$/, "") || null;
  } catch {
    return null;
  }
}

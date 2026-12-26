/** What the tracker looks for. Decided by the link only; says nothing about the card layout. */
export type TrackerCategory = "PHONES" | "CARS" | "UNKNOWN";

const BY_SEGMENT: Record<string, Exclude<TrackerCategory, "UNKNOWN">> = {
  telefony: "PHONES",
  avtomobili: "CARS",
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

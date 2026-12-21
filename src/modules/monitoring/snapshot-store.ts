import type { PrismaClient } from "../../generated/prisma/client.js";
import type { SearchCard } from "../../marketplaces/avito/search-parser.js";
import { classifyCandidate, type Classification } from "../filtering/classify.js";

export interface TrackerRow {
  id: string;
  maxPrice: number;
  baselineAt: Date | null;
}

export interface NewCandidate {
  matchId: string;
  card: SearchCard;
  classification: Classification;
}

export type SnapshotOutcome =
  | { kind: "BASELINE"; saved: number }
  | { kind: "REBASELINE"; saved: number } // every card on the page was unknown: baseline is stale, stored silently
  | { kind: "INCREMENTAL"; candidates: NewCandidate[] };

const MARKETPLACE = "avito";

/**
 * With sort by date a full page of unknown ids means the tracker was not checked for a long time
 * (monitor was off for hours), not that dozens of listings appeared in one interval: those ids are
 * stored like a baseline, without alerts.
 */
export const STALE_PAGE_MIN_CARDS = 10;

/**
 * Stores a VALID snapshot. First valid snapshot = baseline (no alerts).
 * Afterwards every id unknown to this tracker (any position) becomes a candidate exactly once:
 * the match row is written BEFORE any alert, so restarts never re-alert.
 */
export async function processSnapshot(
  prisma: PrismaClient,
  tracker: TrackerRow,
  cards: SearchCard[],
  now: Date,
): Promise<SnapshotOutcome> {
  const ids = cards.map((c) => c.externalId);

  // 1. listings: create unknown, refresh price/last_seen of known
  const existing = await prisma.listing.findMany({
    where: { marketplace: MARKETPLACE, externalListingId: { in: ids } },
    select: { id: true, externalListingId: true, catalogPrice: true },
  });
  const byExt = new Map(existing.map((l) => [l.externalListingId, l]));
  const unseen = cards.filter((c) => !byExt.has(c.externalId));
  if (unseen.length) {
    await prisma.listing.createMany({
      data: unseen.map((c) => ({
        marketplace: MARKETPLACE,
        externalListingId: c.externalId,
        url: c.url,
        title: c.title,
        catalogPrice: c.price,
        firstSeenAt: now,
        lastSeenAt: now,
      })),
      skipDuplicates: true,
    });
  }
  for (const c of cards) {
    const l = byExt.get(c.externalId);
    if (l && c.price !== null && l.catalogPrice !== c.price) {
      await prisma.listing.update({ where: { id: l.id }, data: { catalogPrice: c.price } });
    }
  }
  await prisma.listing.updateMany({
    where: { marketplace: MARKETPLACE, externalListingId: { in: ids } },
    data: { lastSeenAt: now },
  });

  const all = await prisma.listing.findMany({
    where: { marketplace: MARKETPLACE, externalListingId: { in: ids } },
    select: { id: true, externalListingId: true },
  });
  const listingIdByExt = new Map(all.map((l) => [l.externalListingId, l.id]));

  // 2. which of them this tracker already knows
  const known = await prisma.trackerMatch.findMany({
    where: { trackerId: tracker.id, listingId: { in: [...listingIdByExt.values()] } },
    select: { listingId: true },
  });
  const knownSet = new Set(known.map((m) => m.listingId));
  const fresh = cards.filter((c) => !knownSet.has(listingIdByExt.get(c.externalId)!));

  // 3a. baseline (first snapshot, or a stale one: every card unknown)
  const stale = !!tracker.baselineAt && cards.length >= STALE_PAGE_MIN_CARDS && fresh.length === cards.length;
  if (!tracker.baselineAt || stale) {
    await prisma.trackerMatch.createMany({
      data: fresh.map((c) => ({
        trackerId: tracker.id,
        listingId: listingIdByExt.get(c.externalId)!,
        baselineFlag: true,
        firstSeenAt: now,
        firstSeenPosition: c.position,
        catalogTimeRaw: c.timeRaw,
        processingStatus: "BASELINE",
      })),
      skipDuplicates: true,
    });
    if (stale) return { kind: "REBASELINE", saved: fresh.length };
    await prisma.tracker.update({ where: { id: tracker.id }, data: { baselineAt: now, status: "ACTIVE" } });
    return { kind: "BASELINE", saved: fresh.length };
  }

  // 3b. new ids -> candidates
  const candidates: NewCandidate[] = [];
  for (const c of fresh) {
    const classification = classifyCandidate(c.price, tracker.maxPrice);
    try {
      const m = await prisma.trackerMatch.create({
        data: {
          trackerId: tracker.id,
          listingId: listingIdByExt.get(c.externalId)!,
          baselineFlag: false,
          firstSeenAt: now,
          firstSeenPosition: c.position,
          catalogTimeRaw: c.timeRaw,
          processingStatus: classification.kind === "ALERT" ? "ALERT_PENDING" : classification.kind,
        },
        select: { id: true },
      });
      candidates.push({ matchId: m.id, card: c, classification });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") continue; // already recorded
      throw err;
    }
  }
  return { kind: "INCREMENTAL", candidates };
}

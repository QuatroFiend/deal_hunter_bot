import type { PrismaClient } from "../../generated/prisma/client.js";

/**
 * Tracker lifecycle (stored in trackers.status, survives restarts):
 *   DRAFT       created / waiting for the user (e.g. empty results, bad link)
 *   VALIDATING  queued: the monitor opens the link and checks the page
 *   BASELINE    initial snapshot is being stored; set by the user's "start anyway" too (empty page allowed)
 *   ACTIVE      monitored, alerts on new ids
 *   PAUSED      stopped by the user
 *   ERROR       technical problem (load / parse), not monitored
 *   DELETED     soft-deleted
 */
export const TrackerStatus = {
  DRAFT: "DRAFT",
  VALIDATING: "VALIDATING",
  BASELINE: "BASELINE",
  ACTIVE: "ACTIVE",
  PAUSED: "PAUSED",
  ERROR: "ERROR",
  DELETED: "DELETED",
} as const;
export type TrackerStatus = (typeof TrackerStatus)[keyof typeof TrackerStatus];

/** Statuses the monitor opens in the browser. */
export const MONITORED_STATUSES: TrackerStatus[] = ["VALIDATING", "BASELINE", "ACTIVE"];

/** Status after "resume" / "retry": without a baseline the link has to be checked first. */
export const statusToStart = (t: { baselineAt: Date | null }): TrackerStatus => (t.baselineAt ? "ACTIVE" : "VALIDATING");

/** Rows written before the lifecycle existed: STARTING meant "waiting for the first snapshot". */
export async function migrateLegacyStatuses(prisma: PrismaClient): Promise<number> {
  const legacy = { in: ["STARTING", "RECONNECTING", "BLOCKED"] };
  const a = await prisma.tracker.updateMany({ where: { status: legacy, baselineAt: { not: null } }, data: { status: "ACTIVE" } });
  const b = await prisma.tracker.updateMany({ where: { status: legacy, baselineAt: null }, data: { status: "VALIDATING" } });
  return a.count + b.count;
}

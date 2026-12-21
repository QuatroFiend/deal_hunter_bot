import { MONITORED_STATUSES } from "../trackers/tracker-status.js";

/**
 * Logical search slots of the multi-tab monitor: one Android emulator, one Chrome, one tab per slot.
 * A tracker keeps its slot (trackers.slot, unique) while it exists, so its tab and history stay its own;
 * a slot is freed when the tracker is deleted, or handed to a tracker that needs monitoring when its
 * holder is idle (paused, draft, error).
 */
export interface SlotRow {
  id: string;
  status: string;
  slot: number | null;
  createdAt: Date;
}

export interface SlotPlan {
  /** slot changes to store: release (null) first, then the new places */
  changes: { id: string; slot: number | null }[];
  /** tracker id per slot after the changes (slots 1..slotCount, undefined = empty) */
  bySlot: Map<number, string>;
  /** monitored trackers left without a slot: every slot is held by another monitored tracker */
  unplaced: string[];
}

export const isMonitored = (status: string) => (MONITORED_STATUSES as string[]).includes(status);

export function planSlots(rows: SlotRow[], slotCount: number): SlotPlan {
  const changes: SlotPlan["changes"] = [];
  const bySlot = new Map<number, string>();
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const r of rows) {
    const valid = r.slot !== null && r.slot >= 1 && r.slot <= slotCount && r.status !== "DELETED" && !bySlot.has(r.slot);
    if (valid) bySlot.set(r.slot!, r.id);
    else if (r.slot !== null) changes.push({ id: r.id, slot: null });
  }

  const waiting = rows
    .filter((r) => isMonitored(r.status) && ![...bySlot.values()].includes(r.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const unplaced: string[] = [];
  for (const r of waiting) {
    let slot = 0;
    for (let s = 1; s <= slotCount && !slot; s++) if (!bySlot.has(s)) slot = s;
    if (!slot) {
      // take the slot of an idle holder (lowest slot number first)
      for (let s = 1; s <= slotCount && !slot; s++) {
        const holder = byId.get(bySlot.get(s)!)!;
        if (!isMonitored(holder.status)) {
          changes.push({ id: holder.id, slot: null });
          slot = s;
        }
      }
    }
    if (!slot) {
      unplaced.push(r.id);
      continue;
    }
    bySlot.set(slot, r.id);
    changes.push({ id: r.id, slot });
  }
  // a tracker may be released and placed in one plan only if it was moved: keep the last change per id
  const last = new Map(changes.map((c) => [c.id, c]));
  const ordered = [...last.values()].sort((a, b) => (a.slot === null ? 0 : 1) - (b.slot === null ? 0 : 1));
  return { changes: ordered, bySlot, unplaced };
}

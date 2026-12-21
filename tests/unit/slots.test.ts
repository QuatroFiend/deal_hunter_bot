import { describe, expect, it } from "vitest";
import { planSlots, type SlotRow } from "../../src/modules/monitoring/slots.js";

const row = (id: string, status: string, slot: number | null, minute: number): SlotRow => ({
  id,
  status,
  slot,
  createdAt: new Date(Date.UTC(2026, 11, 21, 10, minute)),
});

describe("planSlots — trackers in logical search slots", () => {
  it("places monitored trackers in free slots, oldest first", () => {
    const p = planSlots([row("b", "VALIDATING", null, 2), row("a", "ACTIVE", null, 1), row("c", "ACTIVE", null, 3)], 2);
    expect([...p.bySlot]).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(p.unplaced).toEqual(["c"]);
  });

  it("keeps existing places; nothing to store when nothing changes", () => {
    const p = planSlots([row("a", "ACTIVE", 2, 1), row("b", "ACTIVE", 1, 2)], 2);
    expect(p.changes).toEqual([]);
    expect(p.bySlot.get(1)).toBe("b");
  });

  it("frees the slot of a deleted tracker and of a slot above the limit", () => {
    const p = planSlots([row("a", "DELETED", 1, 1), row("b", "ACTIVE", 3, 2)], 2);
    expect(p.changes).toEqual([
      { id: "a", slot: null },
      { id: "b", slot: 1 },
    ]);
  });

  it("an idle holder (paused) gives its slot to a tracker that needs monitoring; releases come first", () => {
    const p = planSlots([row("a", "PAUSED", 1, 1), row("b", "ACTIVE", 2, 2), row("c", "VALIDATING", null, 3)], 2);
    expect(p.changes).toEqual([
      { id: "a", slot: null },
      { id: "c", slot: 1 },
    ]);
    expect(p.unplaced).toEqual([]);
  });

  it("an idle holder keeps its slot while nobody waits", () => {
    const p = planSlots([row("a", "ERROR", 1, 1), row("b", "ACTIVE", null, 2)], 2);
    expect(p.changes).toEqual([{ id: "b", slot: 2 }]);
  });
});

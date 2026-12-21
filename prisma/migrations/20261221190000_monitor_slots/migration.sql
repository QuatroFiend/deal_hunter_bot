-- Multi-tab monitoring pilot: each tracker sits in a logical search slot (one Chrome tab),
-- its check time and consecutive error count are stored so a restart keeps them.
ALTER TABLE "trackers" ADD COLUMN "slot" INTEGER;
ALTER TABLE "trackers" ADD COLUMN "last_check_at" TIMESTAMPTZ(3);
ALTER TABLE "trackers" ADD COLUMN "error_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "trackers" ADD COLUMN "last_error" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "trackers_slot_key" ON "trackers"("slot");
